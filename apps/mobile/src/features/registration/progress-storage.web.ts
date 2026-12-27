/**
 * Where the registration progress is kept in a browser (Metro picks this file on the web only): the
 * tab's `sessionStorage`, so it survives a reload and the visits to the sign-in and card pages, and
 * is gone with the tab and at sign-out (ADR-010). It holds opaque ids, no names. Unavailable storage
 * reads as no progress.
 */
import type { ProgressBackend } from './progress';

export const PROGRESS_STORAGE_KEY = 'sportspark.registration-progress';

export const secureProgressBackend: ProgressBackend = {
  read: async () => {
    try {
      return globalThis.sessionStorage?.getItem(PROGRESS_STORAGE_KEY) ?? null;
    } catch {
      return null;
    }
  },
  write: async (value) => {
    globalThis.sessionStorage?.setItem(PROGRESS_STORAGE_KEY, value);
  },
};
