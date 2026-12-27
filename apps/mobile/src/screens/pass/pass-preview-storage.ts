/**
 * Browser preview storage: keeps the pass reference for `pnpm demo --web` and the screenshots, in
 * `localStorage`, which is not secure storage. A development build only (`pass-secure-storage.web.ts`);
 * scripts/check-release-bundle.mjs fails if a release contains it.
 */
import type { PassSecureStorage } from './pass-secure-storage';

/** Marks this stand-in in a bundle for scripts/check-release-bundle.mjs (code, not a comment). */
export const STORAGE_KIND = 'Browser preview storage';

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export const passSecureStorage: PassSecureStorage & { kind: string } = {
  kind: STORAGE_KIND,
  getItem: async (key) => storage()?.getItem(key) ?? null,
  setItem: async (key, value) => {
    storage()?.setItem(key, value);
  },
  removeItem: async (key) => {
    storage()?.removeItem(key);
  },
};
