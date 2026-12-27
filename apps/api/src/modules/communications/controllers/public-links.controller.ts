import { Controller, Get, HttpCode, Post, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { NoRecordAuthority, Public, RateLimited } from '../../../kernel';
import { escapeHtml } from '../providers/email-content';
import { MessageLinks, readLinkTarget, type MessageLinkTarget } from '../services/message-links';
import { UnsubscribeService } from '../services/unsubscribe.service';
import { CorrelationId } from './correlation.decorator';

/**
 * The two small web pages behind the links in a message (§4.13, SPK-COMMS-001, SPK-COMMS-007). They
 * are read without signing in, so they show nothing about a person: the first hands a link over to
 * the app or to the browser app, the second switches promotional email off.
 *
 * Opening the unsubscribe page changes nothing, because mail apps and virus scanners open links by
 * themselves; pressing its button does. A mail app's own "Unsubscribe" posts to the same address
 * without a sign-in and expects a plain 200 answer, never a redirect
 * (RFC 8058, https://www.rfc-editor.org/rfc/rfc8058). The token travels in the query, which the
 * access log leaves out.
 */
@Controller()
export class PublicLinksController {
  constructor(
    private readonly unsubscribes: UnsubscribeService,
    private readonly links: MessageLinks,
  ) {}

  @Public()
  @RateLimited('public_views')
  @Get('open')
  open(@Query() query: Record<string, unknown>, @Res() response: Response): void {
    const target = readLinkTarget(query);
    if (target === null) {
      page(response, 404, 'This link does not work', [
        'It may have been cut off by your mail app. Open the Sportspark app: every message you were sent is in your inbox there.',
        ...this.waysIn({ to: 'inbox' }),
      ]);
      return;
    }
    if (this.links.inBrowser(target) !== null) {
      // A link sent before the browser app opened: it leads to the same place, app or not.
      page(response, 200, 'Continue', this.waysIn(target));
      return;
    }
    page(response, 200, 'Continue in the app', [
      appButton(MessageLinks.inApp(target)),
      target.to === 'invitations'
        ? 'If nothing happens, the Sportspark app is not installed on this phone. Install it, then sign in or create an account with the email address the invitation was sent to: it is waiting there.'
        : 'If nothing happens, the Sportspark app is not installed on this phone. Install it, sign in, and you will find this message in your inbox.',
    ]);
  }

  /** The browser first while it is there: it works on every phone. */
  private waysIn(target: MessageLinkTarget): Array<{ html: string }> {
    const inBrowser = this.links.inBrowser(target);
    return [
      ...(inBrowser === null ? [] : [button(inBrowser, 'Continue in the browser')]),
      appButton(MessageLinks.inApp(target)),
    ];
  }

  @Public()
  @RateLimited('public_views')
  @Get('unsubscribe')
  async ask(@Query('t') token: unknown, @Res() response: Response): Promise<void> {
    const sender = await this.unsubscribes.read(token);
    if (sender === null) return notALink(response);
    page(response, 200, 'Stop news emails?', [
      `You will get no more news and offers by email from ${sender.senderName}. Messages about your own registrations, games and payments still come.`,
      { html: '<form method="post"><button type="submit">Stop news emails</button></form>' },
    ]);
  }

  @Public()
  @RateLimited('public_views')
  // Also while another system owns the preferences (§5.6): we sent the email, so we stop it.
  @NoRecordAuthority(
    'Stops the news emails this software sends; a request to stop is never refused.',
  )
  @Post('unsubscribe')
  @HttpCode(200)
  async optOut(
    @Query('t') token: unknown,
    @CorrelationId() correlationId: string | null,
    @Res() response: Response,
  ): Promise<void> {
    const sender = await this.unsubscribes.optOut(token, correlationId);
    if (sender === null) return notALink(response);
    page(response, 200, 'News emails are off', [
      `${sender.senderName} will send you no more news and offers by email. Messages about your own registrations, games and payments still come. You can turn news back on in the app, under Preferences.`,
    ]);
  }
}

function notALink(response: Response): void {
  page(response, 404, 'This link does not work', [
    'It may have been cut off by your mail app. You can turn news emails off in the Sportspark app, under Preferences.',
  ]);
}

function appButton(address: string): { html: string } {
  return button(address, 'Open the app');
}

function button(address: string, label: string): { html: string } {
  return {
    html: `<p><a class="button" href="${escapeHtml(address)}">${escapeHtml(label)}</a></p>`,
  };
}

const STYLE = [
  ':root{color-scheme:light dark}',
  'body{margin:0;padding:32px 20px;font:17px/26px system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif}',
  'main{max-width:480px;margin:0 auto}',
  'h1{font-size:24px;line-height:30px;margin:0 0 16px}',
  'p{margin:0 0 20px}',
  'button,.button{display:inline-block;box-sizing:border-box;min-height:48px;padding:11px 20px;border:2px solid currentColor;border-radius:10px;background:transparent;color:inherit;font:inherit;font-weight:600;text-decoration:none;cursor:pointer}',
  'button:focus-visible,.button:focus-visible{outline:3px solid currentColor;outline-offset:3px}',
].join('');

function page(
  response: Response,
  status: number,
  title: string,
  content: Array<string | { html: string }>,
): void {
  response
    .status(status)
    // The answer's default policy allows nothing at all; this page has its own inline style and
    // posts its form to itself.
    .setHeader(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    )
    .type('html')
    .send(
      `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<meta name="robots" content="noindex">\n<title>${escapeHtml(title)}</title>\n<style>${STYLE}</style>\n</head>\n<body>\n<main>\n<h1>${escapeHtml(title)}</h1>\n${content
        .map((part) => (typeof part === 'string' ? `<p>${escapeHtml(part)}</p>` : part.html))
        .join('\n')}\n</main>\n</body>\n</html>\n`,
    );
}
