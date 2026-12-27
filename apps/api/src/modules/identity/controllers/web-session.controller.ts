import {
  type CanActivate,
  Controller,
  Delete,
  type ExecutionContext,
  HttpCode,
  Inject,
  Injectable,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import {
  CLIENT_INFO_HEADER,
  StartWebSessionBody,
  errors,
  parseClientIdentity,
  type WebSession,
} from '@sportspark/contracts';
import type { Request, Response } from 'express';
import {
  APP_CONFIG,
  type AppConfig,
  NoRecordAuthority,
  Public,
  RateLimited,
  ZodBody,
} from '../../../kernel';
import {
  WEB_SIGN_IN_PROVIDER,
  type GrantedTokens,
  type SignInOutcome,
  type WebSignInProviderPort,
} from '../providers/web-sign-in.provider';
import {
  WEB_SESSION_COOKIE,
  readWebSessionCookie,
  webSessionCookieOptions,
  webSessionCookieValue,
} from '../web-session-cookie';

/**
 * ADR-010: these routes read a cookie, which a browser adds to a request by itself, so they answer
 * only the browser app on its own address. The `Origin` is compared as a whole: the staff site is
 * under the same domain, which a browser counts as the same site. No page can leave out or change
 * its `Origin`, and another origin cannot send the client header without a permission this API does
 * not give together with cookies.
 */
@Injectable()
class BrowserAppOnly implements CanActivate {
  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.config.CUSTOMER_WEB) throw errors.notFound('route');
    const { headers } = context.switchToHttp().getRequest<Request>();
    const sent = headers[CLIENT_INFO_HEADER];
    const client = typeof sent === 'string' ? parseClientIdentity(sent) : null;
    if (
      headers.origin === undefined ||
      headers.origin !== this.config.CUSTOMER_WEB_ORIGIN ||
      client?.app !== 'mobile' ||
      client.platform !== 'web'
    ) {
      throw errors.accessDenied('This address answers only the browser app.');
    }
    return true;
  }
}

/**
 * A family's session in a browser (SPK-UX-001 as PA-23 proposes, §4.13, §4.14; ADR-010; DEC-134).
 * The refresh token lives in a cookie no script can read and only these routes receive; every other
 * route of the API keeps asking for the bearer token. Off unless `CUSTOMER_WEB=on`.
 *
 * Public: the sign-in service's answer or the cookie is the proof. Nothing is stored here, so there
 * is nothing an idempotency key could protect: a code and a refresh token each count once at the
 * service.
 */
@Controller('web-session')
@UseGuards(BrowserAppOnly)
export class WebSessionController {
  constructor(
    @Inject(WEB_SIGN_IN_PROVIDER) private readonly signIn: WebSignInProviderPort,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Public()
  @RateLimited('web_sessions')
  @NoRecordAuthority('starts a browser session at the sign-in service, no record')
  @Post()
  @HttpCode(200)
  async start(
    @ZodBody(StartWebSessionBody) body: StartWebSessionBody,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WebSession> {
    const tokens = this.granted(
      await this.signIn.exchange(body),
      'The sign-in was not accepted. Start it again.',
    );
    // Whoever signed in here before is replaced, also when the service gives no refresh token.
    if (tokens.refreshToken === null) this.clear(response);
    else this.keep(response, tokens.refreshToken, body.keepSignedIn);
    return answer(tokens);
  }

  @Public()
  @RateLimited('web_sessions')
  @NoRecordAuthority('renews a browser session at the sign-in service, no record')
  @Post('renew')
  @HttpCode(200)
  async renew(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<WebSession> {
    const session = readWebSessionCookie(request.headers.cookie);
    if (!session) throw errors.authenticationRequired('Nobody is signed in in this browser.');
    const outcome = await this.signIn.renew(session.refreshToken);
    // Only a refusal ends the session; an outage leaves the cookie for the next try (§4.12).
    if (outcome.kind === 'refused') this.clear(response);
    const tokens = this.granted(outcome, 'The session ended. Sign in again.');
    // A service that does not replace refresh tokens leaves the new one out: the old one stays.
    this.keep(response, tokens.refreshToken ?? session.refreshToken, session.keepSignedIn);
    return answer(tokens);
  }

  @Public()
  @RateLimited('web_sessions')
  @NoRecordAuthority('ends a browser session at the sign-in service, no record')
  @Delete()
  @HttpCode(204)
  async end(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const session = readWebSessionCookie(request.headers.cookie);
    // Signing out works here whatever the service answers; its adapter logs a failure.
    this.clear(response);
    if (session) await this.signIn.revoke(session.refreshToken);
  }

  private granted(outcome: SignInOutcome, refusal: string): GrantedTokens {
    if (outcome.kind === 'granted') return outcome.tokens;
    if (outcome.kind === 'refused') throw errors.authenticationRequired(refusal);
    throw errors.integrationUnavailable('The sign-in service');
  }

  private keep(response: Response, refreshToken: string, keepSignedIn: boolean): void {
    response.cookie(
      WEB_SESSION_COOKIE,
      webSessionCookieValue({ refreshToken, keepSignedIn }),
      webSessionCookieOptions(keepSignedIn ? this.config.CUSTOMER_WEB_STAY_DAYS : null),
    );
  }

  private clear(response: Response): void {
    response.clearCookie(WEB_SESSION_COOKIE, webSessionCookieOptions(null));
  }
}

function answer(tokens: GrantedTokens): WebSession {
  return {
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt?.toISOString() ?? null,
  };
}
