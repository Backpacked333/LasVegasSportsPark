#!/usr/bin/env node
/**
 * Checks what a deployed staff site really sends (spec §4.14, SPK-UX-014): run it after every
 * deployment, whatever serves the site.
 *
 *   node scripts/check-staff-headers.mjs https://staff.example.org
 *   --no-api         the API is on another address, so the site itself has no /v1
 *   --app-links      the customer app is in the stores: both files that let it open links are there
 *   --browser-app <address>
 *                    the browser app is on there (ADR-012): the links lead to it
 *   --wait <seconds> keep trying (a first certificate takes a moment)
 *
 * It fails when a security header listed in apps/staff/vercel.json is missing or different on the
 * page, a deep link or a script; when a source map or the page is served in place of a missing
 * file, or a browser may keep the answer that it is missing; when the page has a script inside it, or
 * its own policy (a site with its own sign-in page names the only places it sends data to) allows
 * any address; when a link of the customer app opens the staff site instead of its own page, or the
 * staff site answers the phones' question which app may open these links; and, unless --no-api is
 * given, when /v1/ready is not answered by the API.
 */
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

/** The headers every answer of the site must carry. */
export function requiredHeaders(file = new URL('../apps/staff/vercel.json', import.meta.url)) {
  const site = JSON.parse(readFileSync(file, 'utf8'));
  return site.headers.find((h) => h.source === '/(.*)').headers;
}

/** What the phones ask before they let the app open a link; both answer JSON or 404. */
const ASSOCIATION_FILES = [
  '/.well-known/apple-app-site-association',
  '/.well-known/assetlinks.json',
];

/**
 * What is wrong with the page itself (§4.14). `apps/staff/scripts/connect-policy.mjs` puts the
 * policy in when the site is built; here it is read back as a browser gets it.
 */
export function pageProblems(html) {
  const wrong = [];
  if (/<script(?![^>]*\ssrc=)[^>]*>/i.test(html)) wrong.push('/: the page has a script inside it');
  for (const [tag] of html.matchAll(/<meta\s[^>]*http-equiv="Content-Security-Policy"[^>]*>/gi)) {
    const policy = /\scontent="([^"]*)"/i.exec(tag)?.[1].replaceAll('&#39;', "'") ?? '';
    const places = /(?:^|;)\s*connect-src\s+([^;]*)/.exec(policy)?.[1]?.trim().split(/\s+/) ?? [];
    const wide = places.filter((place) => !/^('self'|https:\/\/[^/*\s]+\/\S*)$/.test(place));
    if (places.length === 0 || wide.length > 0) {
      wrong.push(
        `/: the page's own policy must name the places it sends data to, and names ${wide.join(' ') || 'none'}`,
      );
    }
  }
  return wrong;
}

/** Every difference between the site and what it must be; empty when all is well. */
export async function checkSite(
  address,
  { api = true, appLinks = false, browserApp = null, headers = requiredHeaders() } = {},
) {
  const base = new URL(address);
  const wrong = [];
  const get = (path) => ask(new URL(path, base));
  const compare = (path, response) => wrong.push(...headerProblems(path, response, headers));
  if (base.protocol !== 'https:') wrong.push('the site must be served over https');

  const page = await get('/');
  if (page.response.status !== 200 || !/<div id="root"/.test(page.text)) {
    wrong.push(`/: answers ${page.response.status} and not the staff site`);
    return wrong;
  }
  compare('/', page.response);
  wrong.push(...pageProblems(page.text));

  const deep = '/a-link-into-the-site';
  const link = await get(deep);
  if (link.response.status !== 200 || link.text !== page.text) {
    wrong.push(
      `${deep}: a link into the site must open the site (answers ${link.response.status})`,
    );
  }
  compare(deep, link.response);

  const scripts = [...page.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  if (!scripts.some((script) => script.startsWith('/assets/'))) {
    wrong.push('/: the page loads none of the built scripts');
  }
  for (const script of scripts) {
    const file = await get(script);
    if (
      file.response.status !== 200 ||
      !/javascript/.test(file.response.headers.get('content-type') ?? '')
    ) {
      wrong.push(`${script}: the site's own script is not served (${file.response.status})`);
    }
    compare(script, file.response);
    if (/sourceMappingURL=/.test(file.text)) wrong.push(`${script}: names its source map`);
    const map = await get(`${script}.map`);
    if (map.response.status === 200 && /"mappings"/.test(map.text)) {
      wrong.push(`${script}.map: the source map is served`);
    }
  }
  // The page in place of a script of an earlier build would be a blank screen after a release.
  const missing = '/assets/no-such-file.js';
  const absent = await get(missing);
  if (absent.response.status !== 404) {
    wrong.push(`${missing}: a missing file must be 404, not ${absent.response.status}`);
  }
  // Going back and forward again brings a file back; a browser that kept the 404 stays blank.
  if (/immutable|max-age=[1-9]/.test(absent.response.headers.get('cache-control') ?? '')) {
    wrong.push(`${missing}: a browser is told to keep the answer that the file is missing`);
  }

  // A link the page does not know still opens it: the page itself says what to do.
  for (const path of ['/link', '/link/', '/link/of-another-version?to=inbox']) {
    const opened = await get(path);
    if (browserApp !== null) {
      const to = opened.response.headers.get('location');
      if (opened.response.status !== 302 || to !== `${browserApp}${path}`) {
        wrong.push(`${path}: must lead to the browser app (${to ?? answered(opened, page)})`);
      }
    } else if (opened.response.status !== 200 || !opened.text.includes('src="/link/link.js"')) {
      wrong.push(
        `${path}: a link of the customer app must open its own page (${answered(opened, page)})`,
      );
    }
    compare(path, opened.response);
  }
  const linkScript = await get('/link/link.js');
  if (!/javascript/.test(linkScript.response.headers.get('content-type') ?? '')) {
    wrong.push(`/link/link.js: the link page's own script is not served`);
  }
  wrong.push(...(await associationProblems(get, page, appLinks)));
  if (api) wrong.push(...(await apiProblems(get)));
  return wrong;
}

/** One question, without following where the answer sends the visitor. */
export async function ask(url, init = {}) {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(20_000),
    ...init,
  });
  return { response, text: await response.text() };
}

/** Every header that is missing from an answer or has another value. */
export function headerProblems(path, response, headers) {
  return headers.flatMap(({ key, value }) => {
    const sent = response.headers.get(key);
    if (sent === value) return [];
    return [`${path}: ${key} is ${sent === null ? 'missing' : `"${sent}"`}, not "${value}"`];
  });
}

/** The phones get their file as JSON, or a 404 while the app is in no store. */
export async function associationProblems(get, page, appLinks) {
  const wrong = [];
  for (const path of ASSOCIATION_FILES) {
    const file = await get(path);
    if (file.response.status === 404 && !appLinks) continue;
    let json = null;
    try {
      json = JSON.parse(file.text);
    } catch {
      // Reported below.
    }
    const type = file.response.headers.get('content-type') ?? '';
    if (file.response.status !== 200 || json === null || !/^application\/json\b/.test(type)) {
      wrong.push(
        `${path}: must be the file as application/json${appLinks ? '' : ', or 404'} (${answered(file, page)})`,
      );
    }
  }
  return wrong;
}

export async function apiProblems(get) {
  const ready = await get('/v1/ready');
  let status = null;
  try {
    status = JSON.parse(ready.text).status;
  } catch {
    // Reported below.
  }
  return ready.response.status === 200 && ['ready', 'degraded'].includes(status)
    ? []
    : [`/v1/ready: the API does not answer through the site (${ready.response.status})`];
}

/** What came instead, in words for the person reading the check. */
export function answered({ response, text }, page) {
  return text === page.text
    ? `${page.name ?? 'the staff site'} answers`
    : `answers ${response.status}, ${response.headers.get('content-type') ?? 'no type'}`;
}

/**
 * Runs a check from the command line: once, or for `--wait <seconds>` until nothing is wrong (a
 * first certificate takes a moment). `options` are the ones besides that, by whether they take a value.
 */
export async function runCheck({ usage, options, check, right }) {
  const args = process.argv.slice(2);
  const take = (name, withValue) => {
    const i = args.indexOf(name);
    if (i < 0) return withValue ? null : false;
    const taken = args.splice(i, withValue ? 2 : 1);
    return withValue ? (taken[1] ?? null) : true;
  };
  const waitSeconds = Number(take('--wait', true) ?? 0);
  const chosen = Object.fromEntries(
    Object.entries(options).map(([name, withValue]) => [name, take(name, withValue)]),
  );
  const [address] = args;
  if (!address || address.startsWith('--')) {
    console.error(`usage: ${usage} [--wait <seconds>]`);
    process.exit(2);
  }
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    let wrong;
    try {
      wrong = await check(address, chosen);
    } catch (error) {
      wrong = [`${address} does not answer: ${error.cause?.message ?? error.message}`];
    }
    if (wrong.length === 0) {
      console.log(`${address}: ${right}`);
      return;
    }
    if (Date.now() >= deadline) {
      console.error(`${address} is not right:\n  ${wrong.join('\n  ')}`);
      process.exit(1);
    }
    await sleep(3_000);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runCheck({
    usage:
      'check-staff-headers.mjs <https address> [--no-api] [--app-links] [--browser-app <address>]',
    options: { '--no-api': false, '--app-links': false, '--browser-app': true },
    check: (address, chosen) =>
      checkSite(address, {
        api: !chosen['--no-api'],
        appLinks: chosen['--app-links'],
        browserApp: chosen['--browser-app'],
      }),
    right: 'every security header is there and the site is served as it must be.',
  });
}
