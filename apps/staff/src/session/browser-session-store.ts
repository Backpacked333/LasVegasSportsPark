/**
 * Staff session storage behind the api-client `SessionStore` (§4.13, §4.14 protected secret
 * storage). The token lives in `sessionStorage`: it ends with the browser tab, is never written to
 * long-lived storage and never put in a URL. How a production staff session is held (for example a
 * server-set cookie) depends on the managed identity provider, DEC-018 (pending).
 *
 * A duplicated tab holds a copy of the session. When one of them renews it, the copies follow
 * (`other-tabs.ts`).
 */
import { parseStoredSession, type Session, type SessionStore } from '@sportspark/api-client';
import type { OtherTabs } from './other-tabs';

export const SESSION_STORAGE_KEY = 'sportspark.staff.session';

export class BrowserSessionStore implements SessionStore {
  constructor(
    private readonly storage: Storage = window.sessionStorage,
    private readonly tabs: OtherTabs | null = null,
  ) {
    tabs?.listen((message) => {
      if (message.kind === 'renewed' && this.read()?.refreshToken === message.usedRefreshToken) {
        this.write(message.session);
      }
    });
  }

  private read(): Session | null {
    return parseStoredSession(this.storage.getItem(SESSION_STORAGE_KEY));
  }

  private write(session: Session): void {
    this.storage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
  }

  async load(): Promise<Session | null> {
    return this.read();
  }

  async save(session: Session): Promise<void> {
    const before = this.read();
    this.write(session);
    const used = before?.refreshToken;
    if (used && used !== session.refreshToken && before.accountId === session.accountId) {
      this.tabs?.tell({ kind: 'renewed', usedRefreshToken: used, session });
    }
  }

  async clear(): Promise<void> {
    this.storage.removeItem(SESSION_STORAGE_KEY);
  }
}
