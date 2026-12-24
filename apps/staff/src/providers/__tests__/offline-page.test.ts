/**
 * §4.15: the stored page (`public/sw.js`). What it keeps and what it never touches, run against
 * the file that ships, with a small stand-in for the browser's cache; and its way out.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import { setUpOfflinePage } from '../offline-page';

const ORIGIN = 'https://desk.example';
const SOURCE = readFileSync(resolve(__dirname, '../../../public/sw.js'), 'utf8');
const page = (release: string) =>
  `<!doctype html><script src="/theme-init.js"></script><script type="module" src="/assets/index-${release}.js"></script><link rel="stylesheet" href="/assets/index-${release}.css"><meta name="site-files" content="/assets/site-${release}.js /assets/shared-${release}.js /assets/site-${release}.css"><div id="root"></div>`;

/** A browser's response remembers the address it came from, and so does a copy of it. */
function from(address: string, response: Response): Response {
  const copy = response.clone.bind(response);
  return Object.defineProperties(response, {
    url: { value: address },
    clone: { value: () => from(address, copy()) },
  });
}

type Handler = (event: Record<string, unknown>) => void;

function worker() {
  const site = { online: true, release: 'aaa' };
  const stores = new Map<string, Map<string, Response>>();
  const pathOf = (key: string | Request) =>
    new URL(typeof key === 'string' ? key : key.url, ORIGIN).pathname;
  const caches = {
    open: async (name: string) => {
      const files = stores.get(name) ?? new Map<string, Response>();
      stores.set(name, files);
      return {
        match: async (key: string | Request) => files.get(pathOf(key))?.clone(),
        put: async (key: string | Request, response: Response) =>
          void files.set(pathOf(key), response),
        delete: async (key: string | Request) => files.delete(pathOf(key)),
        keys: async () => [...files.keys()].map((path) => new Request(`${ORIGIN}${path}`)),
      };
    },
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const fetched: string[] = [];
  const fetch = async (input: string | Request) => {
    const path = pathOf(input);
    fetched.push(path);
    if (!site.online) throw new TypeError('Failed to fetch');
    const html = { headers: { 'content-type': 'text/html' } };
    if (path.startsWith('/assets/')) {
      return path.includes(site.release)
        ? new Response(`built ${path}`, { headers: { 'content-type': 'text/javascript' } })
        : new Response('not found', { status: 404 });
    }
    if (path === '/theme-init.js') {
      return new Response('theme', { headers: { 'content-type': 'text/javascript' } });
    }
    if (path === '/link') return new Response('<!doctype html><h1>Open the app</h1>', html);
    // Every other address answers with the page, as the site's rewrite does.
    const address = new URL(typeof input === 'string' ? input : input.url, ORIGIN).href;
    return from(address, new Response(page(site.release), html));
  };
  const handlers = new Map<string, Handler>();
  runInNewContext(SOURCE, {
    self: {
      location: { origin: ORIGIN },
      addEventListener: (type: string, handler: Handler) => handlers.set(type, handler),
      skipWaiting: vi.fn(),
      clients: { claim: vi.fn(async () => undefined) },
    },
    caches,
    fetch,
    Response,
    URL,
  });
  const lifecycle = async (type: string) => {
    const waits: Promise<unknown>[] = [];
    handlers.get(type)?.({ waitUntil: (p: Promise<unknown>) => waits.push(p) });
    await Promise.all(waits);
  };
  /** The worker's answer, or `null` when it left the request to the browser. */
  const request = async (path: string, init: { mode?: string; method?: string } = {}) => {
    const waits: Promise<unknown>[] = [];
    const answers: Promise<Response>[] = [];
    handlers.get('fetch')?.({
      request: {
        url: new URL(path, ORIGIN).href,
        method: init.method ?? 'GET',
        mode: init.mode ?? 'cors',
      },
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      respondWith: (p: Promise<Response>) => answers.push(p),
    });
    const response = answers.length > 0 ? await answers[0] : null;
    await Promise.all(waits);
    return response ?? null;
  };
  const stored = () => [...stores.values()].flatMap((files) => [...files.keys()]).sort();
  return { site, stores, fetched, lifecycle, request, stored };
}

const navigate = { mode: 'navigate' };

describe('the stored page (§4.15)', () => {
  it('§4.15: a refresh without a connection opens the page and its files', async () => {
    const w = worker();
    await w.lifecycle('install');
    await w.lifecycle('activate');
    w.site.online = false;
    const response = await w.request('/arrival?family=1', navigate);
    expect(await response?.text()).toBe(page('aaa'));
    expect(await (await w.request('/assets/index-aaa.js'))?.text()).toBe(
      'built /assets/index-aaa.js',
    );
    // The staff site itself, which the page loads on its own and only names (vite.config.ts).
    for (const file of ['/assets/site-aaa.js', '/assets/shared-aaa.js', '/assets/site-aaa.css']) {
      expect(await (await w.request(file))?.text()).toBe(`built ${file}`);
    }
    expect(await (await w.request('/theme-init.js'))?.text()).toBe('theme');
  });

  it('§4.14: an API answer, another origin and anything but a plain read are never answered or stored', async () => {
    const w = worker();
    await w.lifecycle('install');
    const before = w.stored();
    w.fetched.length = 0;
    expect(await w.request('/v1/me')).toBeNull();
    expect(await w.request('/v1/attendance/day-sheet?sessionId=1', navigate)).toBeNull();
    expect(await w.request('https://api.example/v1/people')).toBeNull();
    expect(await w.request('/.well-known/apple-app-site-association')).toBeNull();
    expect(await w.request('/arrival', { method: 'POST', mode: 'navigate' })).toBeNull();
    expect(await w.request('/some-other-file.json')).toBeNull();
    expect(w.fetched).toEqual([]);
    expect(w.stored()).toEqual(before);
    expect(before).toEqual([
      '/assets/index-aaa.css',
      '/assets/index-aaa.js',
      '/assets/shared-aaa.js',
      '/assets/site-aaa.css',
      '/assets/site-aaa.js',
      '/index.html',
      '/theme-init.js',
    ]);
  });

  it('a new release shows on the next load, and the files of the old one go', async () => {
    const w = worker();
    await w.lifecycle('install');
    w.site.release = 'bbb';
    expect(await (await w.request('/today', navigate))?.text()).toBe(page('bbb'));
    expect(w.stored()).toEqual([
      '/assets/index-bbb.css',
      '/assets/index-bbb.js',
      '/assets/shared-bbb.js',
      '/assets/site-bbb.css',
      '/assets/site-bbb.js',
      '/index.html',
      '/theme-init.js',
    ]);
    w.site.online = false;
    expect(await (await w.request('/today', navigate))?.text()).toBe(page('bbb'));
  });

  it('§4.14: the address a page was opened with, a sign-in answer for one, is not kept with it', async () => {
    const w = worker();
    await w.lifecycle('install');
    w.site.release = 'bbb';
    await w.request('/sign-in/callback?code=one-time&state=s', navigate);
    const kept = [...w.stores.values()].map((files) => files.get('/index.html'));
    expect(await kept[0]?.clone().text()).toBe(page('bbb'));
    expect(kept.map((response) => response?.url)).toEqual(['']);
  });

  it('another page of the site (an invitation link) never takes the place of the dashboard', async () => {
    const w = worker();
    await w.lifecycle('install');
    expect(await (await w.request('/link', navigate))?.text()).toContain('Open the app');
    w.site.online = false;
    expect(await (await w.request('/today', navigate))?.text()).toBe(page('aaa'));
  });

  it('a built file that is gone is never stored as if it were there', async () => {
    const w = worker();
    await w.lifecycle('install');
    const response = await w.request('/assets/index-old.js');
    expect(response?.status).toBe(404);
    expect(w.stored()).not.toContain('/assets/index-old.js');
  });

  it('it needs nothing the site does not already allow (script-src and connect-src "self")', () => {
    const headers = JSON.parse(
      readFileSync(resolve(__dirname, '../../../vercel.json'), 'utf8'),
    ) as { headers: Array<{ headers: Array<{ key: string; value: string }> }> };
    const csp = headers.headers[0]?.headers.find((h) => h.key === 'Content-Security-Policy')?.value;
    // Without a worker-src of its own, a worker is allowed by script-src.
    expect(csp).toContain("script-src 'self'");
    expect(csp).not.toContain('worker-src');
    expect(csp).toContain("connect-src 'self'");
    expect(SOURCE).not.toMatch(/importScripts|https?:\/\//);
  });
});

describe('setting it up', () => {
  it('registers the one file of the site, and only when the browser has the feature', async () => {
    const register = vi.fn(async () => ({}) as ServiceWorkerRegistration);
    await setUpOfflinePage(true, {
      serviceWorker: { register, getRegistrations: async () => [] },
    });
    expect(register).toHaveBeenCalledWith('/sw.js');
    await expect(setUpOfflinePage(true, {})).resolves.toBeUndefined();
  });

  it('a build with it switched off removes the worker and its cache, and leaves other caches', async () => {
    const register = vi.fn();
    const unregister = vi.fn(async () => true);
    const removed: string[] = [];
    await setUpOfflinePage(false, {
      serviceWorker: {
        register,
        getRegistrations: async () => [{ unregister } as unknown as ServiceWorkerRegistration],
      },
      caches: {
        keys: async () => ['sportspark-staff-page-1', 'other'],
        delete: async (name) => {
          removed.push(name);
          return true;
        },
      },
    });
    expect(register).not.toHaveBeenCalled();
    expect(unregister).toHaveBeenCalledTimes(1);
    expect(removed).toEqual(['sportspark-staff-page-1']);
  });

  it('a browser that refuses it carries on without it', async () => {
    await expect(
      setUpOfflinePage(true, {
        serviceWorker: {
          register: async () => Promise.reject(new Error('blocked')),
          getRegistrations: async () => [],
        },
      }),
    ).resolves.toBeUndefined();
  });
});
