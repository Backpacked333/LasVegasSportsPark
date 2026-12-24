/* global self, caches, fetch, Response, URL */
/**
 * Opens the dashboard again after a refresh without a connection (§4.15): the page itself and its
 * built files, nothing else.
 *
 * - An API answer is never stored: a request for `/v1`, for another origin, or that is not a plain
 *   read is not touched here at all, and only the files below are ever written to the cache.
 * - Online, the page always comes from the site, so a new release shows on the next load as it does
 *   without this file. The stored page is used only when the site cannot be reached.
 * - `VITE_OFFLINE_PAGE=false` in a build removes this file and its cache from every browser that
 *   loads that build (`src/providers/offline-page.ts`).
 */
const CACHE = 'sportspark-staff-page-1';
const PAGE = '/index.html';
/** Files of the site outside /assets, stored under their own address. */
const FILES = ['/theme-init.js', '/field-lines.svg'];

/** What a request may be answered with from the cache: 'page', 'file', or null (not ours). */
function kindOf(request) {
  if (request.method !== 'GET') return null;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return null;
  if (/^\/(v1|\.well-known)(\/|$)/.test(url.pathname)) return null;
  if (request.mode === 'navigate') return 'page';
  if (url.pathname.startsWith('/assets/') || FILES.includes(url.pathname)) return 'file';
  return null;
}

/**
 * The built files a page names, so that they are there the first time they are needed offline: those
 * it loads itself, and those of the staff site, listed with a space between them (vite.config.ts).
 */
function filesOf(html) {
  const named = html.matchAll(/(?<=["'\s])(\/assets\/[^"'?#\s]+)(?=["'\s])/g);
  return [...new Set([...named].map((m) => m[1]))];
}

/** A rewrite answers an unknown address with the page: that is never the file that was asked for. */
function isFile(response) {
  return response.ok && !(response.headers.get('content-type') ?? '').includes('text/html');
}

async function store(paths) {
  const cache = await caches.open(CACHE);
  for (const path of paths) {
    if (await cache.match(path)) continue;
    const response = await fetch(path);
    if (isFile(response)) await cache.put(path, response);
  }
}

/** Keeps the newest page with the files it names, and drops the files of the release before it. */
async function keepPage(response) {
  const html = await response.clone().text();
  // The site serves other pages too (an invitation link's): only the dashboard is kept.
  if (!html.includes('<div id="root">')) return;
  const cache = await caches.open(CACHE);
  const before = await cache.match(PAGE);
  if (before && (await before.text()) === html) return;
  const files = [...filesOf(html), ...FILES];
  if (before) {
    for (const request of await cache.keys()) {
      const path = new URL(request.url).pathname;
      if (path !== PAGE && (FILES.includes(path) || !files.includes(path))) {
        await cache.delete(request);
      }
    }
  }
  await store(files);
  // Last, so that a stored page always has its files. A new response, because the browser would keep
  // the address with the one it got: a sign-in answer's holds a code (§4.14).
  await cache.put(PAGE, new Response(html, { status: 200, headers: response.headers }));
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    fetch(PAGE, { cache: 'no-cache' }).then((response) =>
      response.ok ? keepPage(response) : undefined,
    ),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith('sportspark-staff-page-') && name !== CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const kind = kindOf(event.request);
  if (kind === 'page') {
    event.respondWith(
      (async () => {
        try {
          const response = await fetch(event.request);
          if (response.ok) event.waitUntil(keepPage(response.clone()).catch(() => undefined));
          return response;
        } catch (error) {
          const stored = await (await caches.open(CACHE)).match(PAGE);
          if (!stored) throw error;
          // The stored copy without its redirect history, which a navigation would refuse.
          return new Response(stored.body, { status: 200, headers: stored.headers });
        }
      })(),
    );
  } else if (kind === 'file') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const path = new URL(event.request.url).pathname;
        // A built file's name changes with its content, so a stored one is never out of date.
        const stored = await cache.match(path);
        if (stored) return stored;
        const response = await fetch(event.request);
        if (isFile(response)) await cache.put(path, response.clone());
        return response;
      })(),
    );
  }
});
