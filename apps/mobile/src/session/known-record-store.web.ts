/**
 * Which login account is known to have a record (`known-record-store.ts`), in a browser (Metro picks
 * this file on the web only): its opaque id in the tab's `sessionStorage`, gone with the tab and at
 * sign-out (ADR-010).
 */

export const KNOWN_RECORD_STORAGE_KEY = 'sportspark.account-with-record';

export interface KnownRecordStore {
  read(): string | null;
  write(accountId: string | null): void;
}

export class SecureKnownRecordStore implements KnownRecordStore {
  read(): string | null {
    try {
      return globalThis.sessionStorage?.getItem(KNOWN_RECORD_STORAGE_KEY) || null;
    } catch {
      return null;
    }
  }

  write(accountId: string | null): void {
    try {
      if (accountId === null) globalThis.sessionStorage?.removeItem(KNOWN_RECORD_STORAGE_KEY);
      else globalThis.sessionStorage?.setItem(KNOWN_RECORD_STORAGE_KEY, accountId);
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
