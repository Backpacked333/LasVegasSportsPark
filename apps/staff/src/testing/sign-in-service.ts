/**
 * A stand-in for the sign-in service in tests (DEC-018, pending): it answers as the real one was
 * measured to answer, refusals and oddities included, and keeps its state in memory. The end-to-end
 * script (`e2e/sign-in/run.mjs`) runs the same steps against the real service.
 */
import type { GotrueOptions } from '../account/gotrue-account-service';

export const SIGN_IN_SERVICE = 'https://identity.example.test/auth/v1';
export const PUBLIC_KEY = 'public-key';
export const APP_CLIENT = 'app-client';
/** The one code every authenticator of the stand-in shows. */
export const APP_CODE = '246810';

interface User {
  id: string;
  email: string;
  /** Null after the address was proven, until its owner chooses one (deploy/sign-in). */
  password: string | null;
  confirmed: boolean;
  factors: { id: string; status: 'verified' | 'unverified'; factor_type: 'totp' }[];
  code: { type: 'signup' | 'recovery'; value: string } | null;
  mailedAt: number;
}
interface HeldSession {
  id: string;
  user: User;
  aal: 'aal1' | 'aal2';
  refresh: string;
}
interface Waiting {
  id: string;
  clientId: string;
  returnTo: string;
  state: 'waiting' | 'done';
  user: User | null;
}

class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

export function createSignInService() {
  let now = Date.parse('2026-10-24T12:00:00.000Z');
  let counter = 0;
  const next = (kind: string) => `${kind}-${(counter += 1)}`;
  const users: User[] = [];
  const sessions: HeldSession[] = [];
  const waiting: Waiting[] = [];
  const agreed = new Set<string>();
  const calls: { method: string; path: string; body: Record<string, unknown>; headers: Headers }[] =
    [];
  const mails: { to: string; code: string }[] = [];
  let down = false;
  let refuse: Refusal | null = null;
  let broken: string | null = null;
  let unanswered: string | null = null;

  const describe = (user: User) => ({
    id: user.id,
    email: user.email,
    user_metadata: { email_verified: user.confirmed },
    ...(user.factors.length > 0 ? { factors: user.factors } : {}),
  });
  const token = (session: HeldSession) => `${session.aal}.${session.id}.${session.refresh}`;
  const answer = (session: HeldSession) => {
    session.refresh = next('refresh');
    return {
      access_token: token(session),
      token_type: 'bearer',
      expires_in: 3600,
      refresh_token: session.refresh,
      user: describe(session.user),
    };
  };
  const begin = (user: User) => {
    const session: HeldSession = { id: next('session'), user, aal: 'aal1', refresh: '' };
    sessions.push(session);
    return answer(session);
  };
  const mail = (user: User, type: 'signup' | 'recovery') => {
    if (now - user.mailedAt < 60_000) throw new Refusal(429, 'over_email_send_rate_limit');
    user.mailedAt = now;
    user.code = { type, value: String(100_000 + (counter += 1)) };
    mails.push({ to: user.email, code: user.code.value });
  };
  const byEmail = (email: unknown) => users.find((u) => u.email === String(email).toLowerCase());

  function route(
    method: string,
    path: string,
    body: Record<string, unknown>,
    headers: Headers,
  ): unknown {
    const held = () => {
      const [, id] = (headers.get('Authorization') ?? '').replace('Bearer ', '').split('.');
      const session = sessions.find((s) => s.id === id);
      if (!session) throw new Refusal(403, 'session_not_found');
      return session;
    };
    const guarded = (session: HeldSession) => {
      const verified = session.user.factors.some((f) => f.status === 'verified');
      if (verified && session.aal !== 'aal2') throw new Refusal(401, 'insufficient_aal');
    };
    if (path === '/signup') {
      if (String(body.password).length < 10) throw new Refusal(422, 'weak_password');
      const known = byEmail(body.email);
      if (known?.confirmed) return { id: next('nobody'), identities: [] };
      if (known) {
        mail(known, 'signup');
        return describe(known);
      }
      const user: User = {
        id: next('user'),
        email: String(body.email).toLowerCase(),
        password: String(body.password),
        confirmed: false,
        factors: [],
        code: null,
        mailedAt: 0,
      };
      users.push(user);
      mail(user, 'signup');
      return describe(user);
    }
    if (path === '/resend' || path === '/recover') {
      const known = byEmail(body.email);
      if (known && path === '/recover') mail(known, 'recovery');
      else if (known && !known.confirmed) mail(known, 'signup');
      return {};
    }
    if (path === '/verify') {
      const known = byEmail(body.email);
      if (!known?.code || known.code.type !== body.type || known.code.value !== body.token) {
        throw new Refusal(403, 'otp_expired');
      }
      known.code = null;
      if (!known.confirmed) known.password = null;
      known.confirmed = true;
      return begin(known);
    }
    if (path === '/token?grant_type=password') {
      const known = byEmail(body.email);
      if (!known || known.password !== body.password) throw new Refusal(400, 'invalid_credentials');
      if (!known.confirmed) throw new Refusal(400, 'email_not_confirmed');
      return begin(known);
    }
    if (path === '/token?grant_type=refresh_token') {
      const session = sessions.find((s) => s.refresh === body.refresh_token);
      if (!session) throw new Refusal(400, 'refresh_token_not_found');
      return answer(session);
    }
    if (path === '/user' && method === 'GET') return describe(held().user);
    if (path === '/user' && method === 'PUT') {
      const session = held();
      guarded(session);
      if (session.user.password === body.password) throw new Refusal(422, 'same_password');
      if (String(body.password).length < 10) throw new Refusal(422, 'weak_password');
      session.user.password = String(body.password);
      return describe(session.user);
    }
    if (path === '/logout?scope=local') {
      sessions.splice(sessions.indexOf(held()), 1);
      return null;
    }
    if (path === '/factors') {
      const session = held();
      guarded(session);
      // The name is taken while any set-up holds it, finished or not.
      if (session.user.factors.length > 0) throw new Refusal(422, 'mfa_factor_name_conflict');
      const id = next('factor');
      session.user.factors.push({ id, status: 'unverified', factor_type: 'totp' });
      return { id, type: 'totp', totp: { secret: 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP' } };
    }
    const factor = /^\/factors\/([^/]+)(?:\/(challenge|verify))?$/.exec(path);
    if (factor) {
      const session = held();
      const found = session.user.factors.find((f) => f.id === factor[1]);
      if (!found) throw new Refusal(404, 'mfa_factor_not_found');
      if (method === 'DELETE') {
        guarded(session);
        session.user.factors = session.user.factors.filter((f) => f !== found);
        return { id: found.id };
      }
      if (factor[2] === 'challenge') return { id: next('challenge'), type: 'totp' };
      if (body.code !== APP_CODE) throw new Refusal(422, 'mfa_verification_failed');
      found.status = 'verified';
      session.aal = 'aal2';
      return answer(session);
    }
    const asked = /^\/oauth\/authorizations\/([^/]+)(\/consent)?$/.exec(path);
    if (asked) {
      const { user } = held();
      const request = waiting.find((w) => w.id === asked[1]);
      if (!request || (request.user && request.user !== user)) {
        throw new Refusal(404, 'oauth_authorization_not_found');
      }
      if (request.state === 'done') throw new Refusal(400, 'validation_failed');
      request.user = user;
      const done = () => {
        request.state = 'done';
        return { redirect_url: `${request.returnTo}?code=${next('code')}&state=app-state` };
      };
      if (asked[2]) {
        agreed.add(`${user.id} ${request.clientId}`);
        return done();
      }
      if (agreed.has(`${user.id} ${request.clientId}`)) return done();
      return {
        authorization_id: request.id,
        redirect_uri: request.returnTo,
        client: { id: request.clientId, name: 'The app' },
        user: { id: user.id, email: user.email },
        scope: 'openid email',
      };
    }
    throw new Error(`The stand-in knows no ${method} ${path}`);
  }

  const send: NonNullable<GotrueOptions['fetch']> = async (input, init) => {
    if (down) throw new TypeError('Failed to fetch');
    const path = input.slice(SIGN_IN_SERVICE.length);
    const headers = new Headers(init.headers);
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const method = init.method ?? 'GET';
    calls.push({ method, path, body, headers });
    if (path === broken) throw new TypeError('Failed to fetch');
    const json = (status: number, value: unknown) =>
      new Response(value === null ? null : JSON.stringify(value), { status });
    if (headers.get('apikey') !== PUBLIC_KEY) return json(401, { message: 'No API key found' });
    try {
      if (refuse) throw refuse;
      const value = route(method, path, body, headers);
      if (path === unanswered) {
        unanswered = null;
        throw new TypeError('Failed to fetch');
      }
      return value === null ? json(204, null) : json(200, value);
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      return json(error.status, {
        code: error.status,
        error_code: error.code,
        msg: `The service's own words about ${String(body.email)}`,
      });
    }
  };

  return {
    fetch: send,
    options: {
      url: SIGN_IN_SERVICE,
      key: PUBLIC_KEY,
      fetch: send,
      now: () => new Date(now),
    } satisfies GotrueOptions,
    now: () => new Date(now),
    users,
    sessions,
    calls,
    mails,
    /** The newest code sent to an address. */
    code: (email: string) => mails.filter((m) => m.to === email).at(-1)?.code ?? '',
    addUser(email: string, password: string, more: { authenticator?: boolean } = {}): User {
      const user: User = {
        id: next('user'),
        email,
        password,
        confirmed: true,
        factors: more.authenticator
          ? [{ id: next('factor'), status: 'verified', factor_type: 'totp' }]
          : [],
        code: null,
        mailedAt: 0,
      };
      users.push(user);
      return user;
    },
    /** An app sent a person here: the id in the address of the sign-in page. */
    ask(clientId = APP_CLIENT, returnTo = 'sportspark://sign-in'): string {
      const id = `authorization_${next('request')}`;
      waiting.push({ id, clientId, returnTo, state: 'waiting', user: null });
      return id;
    },
    endRequest(id: string) {
      waiting.splice(
        waiting.findIndex((w) => w.id === id),
        1,
      );
    },
    later(ms: number) {
      now += ms;
    },
    setDown(value: boolean) {
      down = value;
    },
    /** The connection breaks on calls to this one path, until it is set to null. */
    breakOn(path: string | null) {
      broken = path;
    },
    /** The next call to this path does its work, and its answer is lost on the way back. */
    loseAnswerOf(path: string) {
      unanswered = path;
    },
    /** Every call is refused with this answer until it is set to null. */
    refuseWith(status: number | null, code = '') {
      refuse = status === null ? null : new Refusal(status, code);
    },
  };
}
export type SignInServiceDouble = ReturnType<typeof createSignInService>;
