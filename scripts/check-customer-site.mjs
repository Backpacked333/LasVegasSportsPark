#!/usr/bin/env node
/**
 * Checks what the browser app's address really sends (spec §4.14, SPK-UX-001 as PA-23 proposes;
 * ADR-010, ADR-012). release.sh runs it after every release while CUSTOMER_WEB=on:
 *
 *   node scripts/check-customer-site.mjs https://play.example.org
 *   --app-links      the customer app is in the stores: both files that let it open links are there
 *   --wait <seconds> keep trying (a first certificate takes a moment)
 *
 * It fails when a security header is missing or different; when the page does not name the places it
 * sends data to; when an address of the app, a link among them, does not open the app; when a
 * missing built file answers with the page; when a script is not sent whole and in its smallest form;
 * when nobody could sign in, because the API answers no browser at this address or answers one at
 * another; and when the page about deleting an account needs the app.
 */
import { pathToFileURL } from 'node:url';
import {
  apiProblems,
  ask,
  associationProblems,
  headerProblems,
  pageProblems,
  requiredHeaders,
  runCheck,
} from './check-staff-headers.mjs';

/** What only this site sends otherwise: nothing in the browser app uses a camera. */
const OWN = {
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
};

/** The headers every answer of the browser app's site must carry. */
export function customerSiteHeaders() {
  return requiredHeaders().map(({ key, value }) => ({ key, value: OWN[key] ?? value }));
}

/** Every difference between the site and what it must be; empty when all is well. */
export async function checkCustomerSite(address, { appLinks = false } = {}) {
  const base = new URL(address);
  const headers = customerSiteHeaders();
  const wrong = [];
  const get = (path, init) => ask(new URL(path, base), init);
  // What every browser says it takes; Node's own list depends on its version.
  const asBrowser = { headers: { 'accept-encoding': 'gzip, deflate, br, zstd' } };
  if (base.protocol !== 'https:') wrong.push('the site must be served over https');

  const page = { ...(await get('/')), name: 'the browser app' };
  const scripts = [...page.text.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]);
  if (page.response.status !== 200 || !scripts.some((script) => script.startsWith('/_expo/'))) {
    wrong.push(`/: answers ${page.response.status} and not the browser app`);
    return wrong;
  }
  wrong.push(...headerProblems('/', page.response, headers), ...pageProblems(page.text));
  if (!/http-equiv="Content-Security-Policy"/i.test(page.text)) {
    wrong.push('/: the page does not name the places it sends data to');
  }

  // The app itself says what to do with an address it does not know.
  for (const path of ['/registration/offering/any', '/link/?to=inbox', '/sign-in']) {
    const opened = await get(path);
    if (opened.response.status !== 200 || opened.text !== page.text) {
      wrong.push(`${path}: must open the browser app (answers ${opened.response.status})`);
    }
    wrong.push(...headerProblems(path, opened.response, headers));
  }
  for (const script of scripts) {
    const file = await get(script, asBrowser);
    if (
      file.response.status !== 200 ||
      !/javascript/.test(file.response.headers.get('content-type') ?? '')
    ) {
      wrong.push(`${script}: the app's own script is not served (${file.response.status})`);
    }
    if (!/immutable/.test(file.response.headers.get('cache-control') ?? '')) {
      wrong.push(`${script}: a browser is not told to keep it, and loads it again every time`);
    }
    if (file.response.headers.get('content-encoding') !== 'br') {
      wrong.push(`${script}: is not sent in its smallest form, and the first visit takes longer`);
    }
    wrong.push(...headerProblems(script, file.response, headers));
  }
  // The page in place of a script of an earlier build would be a blank screen after a release.
  for (const missing of ['/_expo/no-such-file.js', '/assets/no-such-file.webp']) {
    const absent = await get(missing);
    if (absent.response.status !== 404) {
      wrong.push(`${missing}: a missing file must be 404, not ${absent.response.status}`);
    }
    if (/immutable|max-age=[1-9]/.test(absent.response.headers.get('cache-control') ?? '')) {
      wrong.push(`${missing}: a browser is told to keep the answer that the file is missing`);
    }
  }

  const deletion = await get('/delete-account/');
  if (
    deletion.response.status !== 200 ||
    !/delete/i.test(/<h1>(.*?)<\/h1>/.exec(deletion.text)?.[1] ?? '')
  ) {
    wrong.push(`/delete-account/: must say how to delete an account (${deletion.response.status})`);
  }
  wrong.push(...(await associationProblems(get, page, appLinks)), ...(await apiProblems(get)));

  // Nobody is signed in in this check: 401 says that a browser at this address could be.
  const renew = async (origin) =>
    (
      await get('/v1/web-session/renew', {
        method: 'POST',
        headers: { origin, 'x-sportspark-client': 'sportspark-mobile/999.0.0 (web)' },
      })
    ).response.status;
  const here = await renew(base.origin);
  if (here !== 401) {
    wrong.push(
      `/v1/web-session: the API must know the browser app at ${base.origin} (answers ${here}, not 401)`,
    );
  }
  const elsewhere = await renew('https://elsewhere.invalid');
  if (elsewhere !== 403) {
    wrong.push(`/v1/web-session: another site must be refused (answers ${elsewhere}, not 403)`);
  }
  return wrong;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await runCheck({
    usage: 'check-customer-site.mjs <https address> [--app-links]',
    options: { '--app-links': false },
    check: (address, chosen) => checkCustomerSite(address, { appLinks: chosen['--app-links'] }),
    right: 'the browser app is served as it must be, and the API knows it.',
  });
}
