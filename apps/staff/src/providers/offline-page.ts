/**
 * The stored page (`public/sw.js`, §4.15): registered in a built site, so a refresh without a
 * connection opens the dashboard and not the browser's error page. It holds the page and its built
 * files only, never an API answer.
 *
 * A build with `VITE_OFFLINE_PAGE=false` takes it out of every browser that loads it, with its
 * cache. Never used by the development server or the demo.
 */
const CACHE_PREFIX = 'sportspark-staff-page-';

export interface OfflinePageHost {
  serviceWorker?: Pick<ServiceWorkerContainer, 'register' | 'getRegistrations'>;
  caches?: Pick<CacheStorage, 'keys' | 'delete'>;
}

export async function setUpOfflinePage(enabled: boolean, host: OfflinePageHost): Promise<void> {
  if (!host.serviceWorker) return;
  try {
    if (enabled) {
      await host.serviceWorker.register('/sw.js');
      return;
    }
    for (const registration of await host.serviceWorker.getRegistrations()) {
      await registration.unregister();
    }
    for (const name of (await host.caches?.keys()) ?? []) {
      if (name.startsWith(CACHE_PREFIX)) await host.caches?.delete(name);
    }
  } catch {
    // A browser that refuses it (private window, blocked storage) works as it did without it.
  }
}
