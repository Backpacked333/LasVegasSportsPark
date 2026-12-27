/**
 * Browser preview storage: the web build's stand-in for `known-record-store.ts` (Metro picks this
 * file on the web only; the app's iOS and Android bundles never contain it, and
 * scripts/check-release-bundle.mjs fails if they do). Kept in sessionStorage beside the preview's
 * session, under the same key.
 */

/** Marks this stand-in in a bundle for scripts/check-release-bundle.mjs (code, not a comment). */
export const STORAGE_KIND = 'Browser preview storage';

export const KNOWN_RECORD_STORAGE_KEY = 'sportspark.account-with-record';

export interface KnownRecordStore {
  read(): string | null;
  write(accountId: string | null): void;
}

export class SecureKnownRecordStore implements KnownRecordStore {
  readonly kind = STORAGE_KIND;

  read(): string | null {
    try {
      return globalThis.sessionStorage?.getItem(KNOWN_RECORD_STORAGE_KEY) || null;
    } catch {
      return null;
    }
  }

  write(accountId: string | null): void {
    try {
      globalThis.sessionStorage?.setItem(KNOWN_RECORD_STORAGE_KEY, accountId ?? '');
    } catch {
      // Not remembered.
    }
  }
}

export class MemoryKnownRecordStore implements KnownRecordStore {
  constructor(private value: string | null = null) {}

  read(): string | null {
    return this.value;
  }

  write(accountId: string | null): void {
    this.value = accountId;
  }
}
