import type { SignInOutcome, WebSignInProviderPort } from './web-sign-in.provider';

/**
 * A deterministic sign-in service for tests (§5.2). A code `good-<name>` signs in; any other is
 * refused. Codes and refresh tokens count once, so a second use is refused, as at a real service.
 * `down` answers nothing: the call may have arrived and its outcome is unknown.
 */
export class FakeWebSignInProvider implements WebSignInProviderPort {
  down = false;
  /** False: the service cannot end a session itself. */
  canRevoke = true;
  /** False: the service gives no refresh token. */
  givesRefreshTokens = true;
  /** Every call that arrived, in order. */
  readonly calls: Array<{ call: 'exchange' | 'renew' | 'revoke'; value: string }> = [];
  private readonly spent = new Set<string>();
  private readonly live = new Set<string>();
  private count = 0;

  constructor(readonly accessTokenExpiresAt: Date | null = null) {}

  async exchange(request: { code: string }): Promise<SignInOutcome> {
    this.calls.push({ call: 'exchange', value: request.code });
    if (this.down) return { kind: 'unavailable' };
    if (!request.code.startsWith('good-') || this.spent.has(request.code)) {
      return { kind: 'refused' };
    }
    this.spent.add(request.code);
    return this.grant();
  }

  async renew(refreshToken: string): Promise<SignInOutcome> {
    this.calls.push({ call: 'renew', value: refreshToken });
    if (this.down) return { kind: 'unavailable' };
    return this.live.delete(refreshToken) ? this.grant() : { kind: 'refused' };
  }

  async revoke(refreshToken: string): Promise<boolean> {
    this.calls.push({ call: 'revoke', value: refreshToken });
    if (this.down || !this.canRevoke) return false;
    this.live.delete(refreshToken);
    return true;
  }

  private grant(): SignInOutcome {
    this.count += 1;
    const refreshToken = this.givesRefreshTokens ? `refresh-${this.count}` : null;
    if (refreshToken) this.live.add(refreshToken);
    return {
      kind: 'granted',
      tokens: {
        accessToken: `access-${this.count}`,
        expiresAt: this.accessTokenExpiresAt,
        refreshToken,
      },
    };
  }
}
