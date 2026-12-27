/**
 * What the app keeps in a browser (`*.web.ts`; ADR-010): each file keeps what its native module keeps,
 * under the same key, in the browser's storage. The demo's session and pass carry the marker that
 * scripts/check-release-bundle.mjs refuses in every release. Jest runs as iOS, so the files are
 * imported by their full names here; the app never imports them directly (Metro picks them on the
 * web only).
 */
import {
  PROGRESS_STORAGE_KEY,
  secureProgressBackend,
} from '../../features/registration/progress-storage.web';
import { passSecureStorage } from '../../screens/pass/pass-preview-storage';
import { NO_STORAGE } from '../../screens/pass/pass-secure-storage.web';
import {
  KNOWN_RECORD_STORAGE_KEY,
  SecureKnownRecordStore,
} from '../../session/known-record-store.web';
import { SESSION_STORAGE_KEY, SecureSessionStore } from '../../session/secure-session-store.web';
import {
  PERSON_FILTER_STORAGE_KEY,
  SecurePersonFilterStore,
} from '../../ui/person-filter-store.web';
import { SecureThemeStore, THEME_STORAGE_KEY } from '../../ui/secure-theme-store.web';

class MemoryStorage {
  private readonly values = new Map<string, string>();
  getItem(key: string) {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.values.set(key, value);
  }
  removeItem(key: string) {
    this.values.delete(key);
  }
}

const globals = globalThis as { localStorage?: unknown; sessionStorage?: unknown };
let local: MemoryStorage;
let session: MemoryStorage;

beforeEach(() => {
  local = new MemoryStorage();
  session = new MemoryStorage();
  globals.localStorage = local;
  globals.sessionStorage = session;
});

afterEach(() => {
  delete globals.localStorage;
  delete globals.sessionStorage;
});

describe('storage in a browser (web build only)', () => {
  it('the demo’s session and pass carry the marker the release-bundle check refuses', () => {
    expect(new SecureSessionStore().kind).toBe('Browser preview storage');
    expect(passSecureStorage.kind).toBe('Browser preview storage');
  });

  it('a release keeps no pass in a browser (ADR-010)', async () => {
    await NO_STORAGE.setItem('sportspark.pass.acct-1', '{"passId":"p"}');
    expect(await NO_STORAGE.getItem('sportspark.pass.acct-1')).toBeNull();
    await expect(NO_STORAGE.removeItem('sportspark.pass.acct-1')).resolves.toBeUndefined();
  });

  it('keeps the Legends mode choice in localStorage under the native key', () => {
    const store = new SecureThemeStore();
    expect(store.read()).toBeNull();
    store.write('legends');
    expect(local.getItem(THEME_STORAGE_KEY)).toBe('legends');
    expect(new SecureThemeStore().read()).toBe('legends');
    local.setItem(THEME_STORAGE_KEY, 'neon');
    expect(store.read()).toBeNull();
  });

  it('keeps the session in sessionStorage for the open tab only', async () => {
    const store = new SecureSessionStore();
    const value = { token: 't', expiresAt: null, accountId: 'acct-1' };
    expect(await store.load()).toBeNull();
    await store.save(value);
    expect(JSON.parse(session.getItem(SESSION_STORAGE_KEY) ?? 'null')).toEqual(value);
    expect(local.getItem(SESSION_STORAGE_KEY)).toBeNull();
    expect(await new SecureSessionStore().load()).toEqual(value);
    await store.clear();
    expect(await store.load()).toBeNull();
  });

  it('keeps the demo’s pass in localStorage, and ids of a person for the open tab only', async () => {
    await passSecureStorage.setItem('sportspark.pass.acct-1', '{"passId":"p"}');
    expect(await passSecureStorage.getItem('sportspark.pass.acct-1')).toBe('{"passId":"p"}');
    await passSecureStorage.removeItem('sportspark.pass.acct-1');
    expect(await passSecureStorage.getItem('sportspark.pass.acct-1')).toBeNull();

    expect(await secureProgressBackend.read()).toBeNull();
    await secureProgressBackend.write('{"accountId":"acct-1"}');
    expect(await secureProgressBackend.read()).toBe('{"accountId":"acct-1"}');
    new SecurePersonFilterStore().write('person-1');
    expect(new SecurePersonFilterStore().read()).toBe('person-1');
    new SecureKnownRecordStore().write('acct-1');
    expect(new SecureKnownRecordStore().read()).toBe('acct-1');
    for (const key of [PROGRESS_STORAGE_KEY, PERSON_FILTER_STORAGE_KEY, KNOWN_RECORD_STORAGE_KEY]) {
      expect(session.getItem(key)).not.toBeNull();
      expect(local.getItem(key)).toBeNull();
    }
  });

  it('reads nothing, and never throws on a read, where the browser offers no storage', async () => {
    delete globals.localStorage;
    delete globals.sessionStorage;
    expect(new SecureThemeStore().read()).toBeNull();
    expect(() => new SecureThemeStore().write('legends')).not.toThrow();
    expect(await new SecureSessionStore().load()).toBeNull();
    expect(await passSecureStorage.getItem('k')).toBeNull();
    expect(await secureProgressBackend.read()).toBeNull();
  });
});
