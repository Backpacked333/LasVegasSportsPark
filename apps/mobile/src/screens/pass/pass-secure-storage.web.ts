/**
 * The facility pass in a browser (Metro picks this file on the web only). A browser has no secure
 * store, so nothing of the pass is kept: it is shown when the API answers, and not without a
 * connection (SCR-C-05; ADR-010, section 3.5 of its specification). A development build keeps the
 * preview's (`pass-preview-storage.ts`); Metro folds the conditional and a release has no trace of it.
 */
import type * as PreviewModule from './pass-preview-storage';
import type { PassSecureStorage } from './pass-secure-storage';

export const NO_STORAGE: PassSecureStorage = {
  getItem: async () => null,
  setItem: async () => undefined,
  removeItem: async () => undefined,
  keeps: false,
};

export const passSecureStorage: PassSecureStorage = __DEV__
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports -- must stay a conditional require so release bundles drop the module
    (require('./pass-preview-storage') as typeof PreviewModule).passSecureStorage
  : NO_STORAGE;
