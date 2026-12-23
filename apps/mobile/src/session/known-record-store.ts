/**
 * Which login account on this device is known to have a record at the park (`GET /v1/me` answered
 * with a person). `AccountGate` needs that answer before it opens a screen about a person; without
 * a connection there is no answer, and the facility pass has to open exactly then (SCR-C-05,
 * §4.15 "works offline"). So the last answer is remembered here beside the session: the account's
 * id or nothing, never a name and never a secret. It is forgotten on sign-out and when the session
 * ends. It decides only what the app draws; every read is still answered by the API.
 */
import * as SecureStore from 'expo-secure-store';

export const KNOWN_RECORD_STORAGE_KEY = 'sportspark.account-with-record';

export interface KnownRecordStore {
  /** The account id that is known to have a record, or null. */
  read(): string | null;
  write(accountId: string | null): void;
}

const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

export class SecureKnownRecordStore implements KnownRecordStore {
  read(): string | null {
    try {
      return SecureStore.getItem(KNOWN_RECORD_STORAGE_KEY, OPTIONS) || null;
    } catch {
      return null;
    }
  }

  write(accountId: string | null): void {
    try {
      SecureStore.setItem(KNOWN_RECORD_STORAGE_KEY, accountId ?? '', OPTIONS);
    } catch {
      // Not remembered: the next start without a connection says the account could not be read.
    }
  }
}

/** Tests and providers without a device store. */
export class MemoryKnownRecordStore implements KnownRecordStore {
  constructor(private value: string | null = null) {}

  read(): string | null {
    return this.value;
  }

  write(accountId: string | null): void {
    this.value = accountId;
  }
}
