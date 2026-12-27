/**
 * The session of the app in a browser (ADR-010; SPK-UX-001 as PA-23 proposes, §4.13, §4.14).
 *
 * The access token is in this page's memory only. What renews it is a cookie that no script can
 * read, so a reload, a second tab and a new visit all begin by asking the API for a token.
 *
 * - One session per browser: every tab follows a sign-in, a renewal and a sign-out (`SessionTabs`),
 *   and one tab renews at a time, because the sign-in service takes a refresh token once.
 * - An outage is not a sign-out (§4.12). A page that opens during one does not know whether somebody
 *   is signed in and says so (`undecided`) until it can ask.
 * - A renewed token is checked for its account. The cookie is the browser's, so another tab may have
 *   signed in as somebody else; the page then starts afresh instead of showing one person's records
 *   to another. That holds after a sign-out too: this page still remembers what the first one typed.
 * - Signing out holds without a connection: it is noted in the browser first, and no page renews
 *   until the API has ended the session.
 */
import {
  OidcError,
  REFRESH_AHEAD_MS,
  type Schema,
  type Session,
  type SessionStore,
} from '@sportspark/api-client';
import type { WebSessionApi } from './web-session-api';

/** How long signing out waits for the API; the note in the browser holds either way. */
export const LEAVE_WAIT_MS = 4_000;

export type TabMessage =
  { kind: 'signed_in'; session: Session } | { kind: 'signed_out' } | { kind: 'ended' };

/** The other tabs of this site that are open now. Nothing told here is stored. */
export interface SessionTabs {
  tell(message: TabMessage): void;
  listen(heard: (message: TabMessage) => void): void;
}

/**
 * What this browser remembers about its session, never the session itself: `in` (the cookie may be
 * there), `leaving` (signed out, but the API has not confirmed it) or nothing, so that a visitor who
 * never signed in is not kept waiting. `unknown` where the browser offers no storage.
 */
export interface SessionNote {
  read(): 'in' | 'leaving' | 'none' | 'unknown';
  write(note: 'in' | 'leaving' | 'none'): void;
}

export interface BrowserSessionEnvironment {
  now(): Date;
  tabs: SessionTabs | null;
  note: SessionNote;
  /** Runs `task` while no other tab runs one. */
  alone<T>(task: () => Promise<T>): Promise<T>;
  /** Forgets what this tab keeps about the person who signed out. */
  forget(): void;
  /** Opens the app afresh, at its first screen. */
  startAfresh(): void;
}

/** What happened to the session outside the screen that is open. */
export type SessionChange =
  | { kind: 'signed_in'; session: Session }
  | { kind: 'signed_out' }
  /** The sign-in service no longer accepts it: the person signs in again. */
  | { kind: 'ended' };

const isEnded = (error: unknown) => error instanceof OidcError && error.code === 'session_ended';

export class BrowserSession implements SessionStore {
  private current: Session | null = null;
  /** The account this page last worked for, also after it signed out. */
  private lastAccount: string | null = null;
  private opening: Promise<void> | null = null;
  private opened = false;
  private unanswered = false;
  private renewing: Promise<void> | null = null;
  /** Rises with every change of who is signed in, so an answer that comes too late is dropped. */
  private turn = 0;
  private readonly listeners = new Set<(change: SessionChange) => void>();

  constructor(
    private readonly api: WebSessionApi,
    private readonly env: BrowserSessionEnvironment,
  ) {
    env.tabs?.listen((message) => this.hear(message));
  }

  /** Nobody could be asked yet whether somebody is signed in here. */
  get undecided(): boolean {
    return this.unanswered;
  }

  subscribe(listener: (change: SessionChange) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async load(): Promise<Session | null> {
    if (!this.opened) {
      this.opening ??= this.open().finally(() => {
        this.opened = true;
      });
      await this.opening;
      return this.current;
    }
    if (!this.current) return null;
    // Signed out in a tab this one did not hear (a page the browser had put to sleep).
    if (this.env.note.read() === 'leaving' || this.env.note.read() === 'none') {
      this.leave('signed_out');
      return null;
    }
    if (this.due(this.current)) await this.renew();
    return this.current;
  }

  /**
   * The browser shows a page again that it had put away whole, with what stood on it (its back
   * button). Who is signed in may be somebody else by now, or nobody.
   */
  async shownAgain(): Promise<void> {
    if (!(await this.load())) return;
    await this.renew();
  }

  /** Asks again after an outage; the answer arrives as a change. */
  async retry(): Promise<void> {
    if (this.unanswered) await this.renew();
  }

  /** Exchanges the code of a finished sign-in (`browser-sign-in.ts`). */
  async start(body: Schema<'StartWebSessionBody'>): Promise<Session> {
    const { accessToken, expiresAt } = await this.env.alone(async () => {
      const started = await this.api.start(body);
      this.env.note.write('in');
      return started;
    });
    this.turn += 1;
    this.opened = true;
    this.unanswered = false;
    this.current = { token: accessToken, expiresAt, accountId: null, renewable: true };
    return this.current;
  }

  /** Once the account is known, the other tabs are told: they are signed in now, or as this one. */
  async save(session: Session): Promise<void> {
    this.current = { ...session, renewable: true };
    this.opened = true;
    if (this.current.accountId !== null) {
      this.lastAccount = this.current.accountId;
      this.env.tabs?.tell({ kind: 'signed_in', session: this.current });
    }
  }

  /** Signs out here, in every other tab and at the sign-in service. */
  async clear(): Promise<void> {
    if (!this.current) return;
    this.turn += 1;
    this.current = null;
    this.env.note.write('leaving');
    this.env.forget();
    this.env.tabs?.tell({ kind: 'signed_out' });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LEAVE_WAIT_MS);
    });
    await Promise.race([this.finishLeaving(), late]);
    clearTimeout(timer);
  }

  private due(session: Session): boolean {
    // A sign-in that is still finding or making its account is minutes old at most.
    if (session.accountId === null) return false;
    const expires = session.expiresAt === null ? Number.NaN : Date.parse(session.expiresAt);
    return !Number.isNaN(expires) && expires - this.env.now().getTime() <= REFRESH_AHEAD_MS;
  }

  private async open(): Promise<void> {
    const note = this.env.note.read();
    if (note === 'leaving') void this.finishLeaving();
    else if (note !== 'none') await this.renew();
  }

  private renew(): Promise<void> {
    this.renewing ??= this.renewNow().finally(() => {
      this.renewing = null;
    });
    return this.renewing;
  }

  private async renewNow(): Promise<void> {
    const turn = this.turn;
    const before = this.current;
    let next: Session | null;
    try {
      next = await this.env.alone(async () => {
        // While this tab waited, another one may have renewed, signed in or signed out.
        if (turn !== this.turn || this.current !== before) return this.current;
        const renewed = await this.askForSession();
        // Told before the lock is let go, so a tab that waits for it does not renew again.
        if (turn === this.turn) this.env.tabs?.tell({ kind: 'signed_in', session: renewed });
        return renewed;
      });
    } catch (error) {
      if (turn !== this.turn || this.current !== before) return;
      if (!isEnded(error)) {
        this.unanswered = before === null;
        return;
      }
      this.env.note.write('none');
      this.leave('ended');
      this.env.tabs?.tell({ kind: 'ended' });
      return;
    }
    if (!next || turn !== this.turn || this.current !== before) return;
    this.follow(next);
  }

  private async askForSession(): Promise<Session> {
    const { accessToken, expiresAt } = await this.api.renew();
    const accountId = await this.api.accountOf(accessToken);
    if (accountId === null) {
      // A sign-in that never got as far as an account: nothing here can use it.
      await this.api.end();
      throw new OidcError('session_ended', 'No account belongs to this session.');
    }
    return { token: accessToken, expiresAt, accountId, renewable: true };
  }

  /** The session of this browser is now `next`, whichever tab brought it. */
  private follow(next: Session): void {
    const before = this.current;
    this.unanswered = false;
    const known = before?.accountId ?? this.lastAccount;
    if (known !== null && known !== next.accountId) {
      this.turn += 1;
      this.current = null;
      this.env.forget();
      this.env.startAfresh();
      return;
    }
    this.current = next;
    this.lastAccount = next.accountId;
    if (!before && this.opened) this.emit({ kind: 'signed_in', session: next });
  }

  private leave(kind: 'signed_out' | 'ended'): void {
    const known = this.current !== null || this.unanswered;
    this.turn += 1;
    this.current = null;
    this.unanswered = false;
    // A session that ended is signed in to again, at the same step; a sign-out leaves nothing.
    if (kind === 'signed_out') this.env.forget();
    if (known && this.opened) this.emit({ kind });
  }

  private hear(message: TabMessage): void {
    if (message.kind === 'signed_in') {
      // An answer this tab is still waiting for is older than what it hears.
      if (this.current?.token !== message.session.token) this.follow(message.session);
    } else {
      this.leave(message.kind);
    }
  }

  private async finishLeaving(): Promise<void> {
    try {
      await this.env.alone(async () => {
        // Somebody may have signed in since, in this tab or another.
        if (this.env.note.read() !== 'leaving') return;
        await this.api.end();
        this.env.note.write('none');
      });
    } catch {
      // The note stays, and the next page that opens tries again.
    }
  }

  private emit(change: SessionChange): void {
    for (const listener of this.listeners) listener(change);
  }
}
