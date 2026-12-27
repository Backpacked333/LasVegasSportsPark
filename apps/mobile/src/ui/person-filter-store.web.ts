/**
 * The household "who" filter in a browser (Metro picks this file on the web only): an opaque id in
 * the tab's `sessionStorage`, gone with the tab and at sign-out (ADR-010). Unavailable storage leaves
 * "Everyone".
 */

export const PERSON_FILTER_STORAGE_KEY = 'sportspark.person-filter';

export interface PersonFilterStore {
  read(): string | null;
  write(personId: string | null): void;
}

export class SecurePersonFilterStore implements PersonFilterStore {
  read(): string | null {
    try {
      return globalThis.sessionStorage?.getItem(PERSON_FILTER_STORAGE_KEY) || null;
    } catch {
      return null;
    }
  }

  write(personId: string | null): void {
    try {
      if (personId === null) globalThis.sessionStorage?.removeItem(PERSON_FILTER_STORAGE_KEY);
      else globalThis.sessionStorage?.setItem(PERSON_FILTER_STORAGE_KEY, personId);
    } catch {
      // The choice applies until the page closes.
    }
  }
}

export class MemoryPersonFilterStore implements PersonFilterStore {
  constructor(private value: string | null = null) {}

  read(): string | null {
    return this.value;
  }

  write(personId: string | null): void {
    this.value = personId;
  }
}
