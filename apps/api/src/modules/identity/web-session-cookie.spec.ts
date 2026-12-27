import { describe, expect, it } from 'vitest';
import {
  WEB_SESSION_COOKIE,
  readWebSessionCookie,
  webSessionCookieValue,
} from './web-session-cookie';

const pair = (value: string) => `${WEB_SESSION_COOKIE}=${encodeURIComponent(value)}`;

describe('the cookie of a browser session (ADR-010, §4.14)', () => {
  it('reads back what was written, whatever characters the refresh token has', () => {
    for (const session of [
      { refreshToken: 'abc.def-ghi_~', keepSignedIn: true },
      { refreshToken: 'a+b/c==; d=é.stay.', keepSignedIn: false },
    ]) {
      const header = `theme=dark; ${pair(webSessionCookieValue(session))}; other=1`;
      expect(readWebSessionCookie(header)).toEqual(session);
    }
  });

  it('is no session when it is missing, malformed, or there are two of the name', () => {
    for (const header of [
      undefined,
      '',
      'other=1',
      pair(''),
      pair('stay.'),
      pair('forever.token'),
      `${WEB_SESSION_COOKIE}=%E0%A4%A`,
      `x${pair('stay.token')}`,
      `${pair('stay.ours')}; ${pair('stay.theirs')}`,
    ]) {
      expect(readWebSessionCookie(header), String(header)).toBeNull();
    }
  });
});
