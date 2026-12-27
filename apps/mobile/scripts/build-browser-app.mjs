// The browser app's release, as the web image serves it (ADR-012, §4.14):
//
//   node scripts/build-browser-app.mjs <folder>          (pnpm export:web writes dist-web)
//
// exports the app for browsers, checks that no development code is in it, and writes into its page
// which files it needs first (ADR-013) and which places it may send data to: its own address, which
// is the API's too, and the sign-in service. The web server's policy cannot name that service, which differs per build, so it allows
// any https address; a browser keeps to both. app.config.ts (`SPORTSPARK_ENV=browser`) says which
// settings the build needs and refuses to be made without them. Beside every script stands its
// compressed copy (.br), made once here with more care than a server can take per visit: it is a
// quarter smaller than what the server would make of it.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The page with its own `connect-src` policy; throws when the page is not what it must be. */
export function withConnectPolicy(html, issuer) {
  if (/<script(?![^>]*\ssrc=)[^>]*>/i.test(html)) {
    throw new Error('The page has a script inside it, which its policy forbids.');
  }
  const { origin, protocol } = new URL(issuer);
  if (protocol !== 'https:') throw new Error('SPORTSPARK_AUTH_ISSUER must be an https address.');
  const policy = `connect-src 'self' ${origin}/`.replaceAll("'", '&#39;');
  const head = '<meta charset="utf-8" />';
  if (!html.includes(head)) throw new Error('The page of the export is not as expected.');
  return html.replace(
    head,
    `${head}\n    <meta http-equiv="Content-Security-Policy" content="${policy}" />`,
  );
}

/**
 * The page asking at once for what every visit needs and would otherwise find out about one after
 * another: the fonts, and the frame around each screen. Nothing is shown before both are there.
 */
export function withFirstFiles(html, files) {
  const first = [
    ...files.filter((file) => file.endsWith('.woff2')).map((file) => ['font', file]),
    ...files.filter((file) => /\/_layout-[^/]+\.js$/.test(file)).map((file) => ['script', file]),
  ];
  if (!first.some(([as]) => as === 'font') || !first.some(([as]) => as === 'script')) {
    throw new Error('The files that every visit needs are not in the export.');
  }
  const links = first.map(([as, file]) =>
    as === 'font'
      ? `<link rel="preload" as="font" type="font/woff2" href="${file}" crossorigin />`
      : `<link rel="preload" as="script" href="${file}" />`,
  );
  return html.replace('</head>', `  ${links.join('\n    ')}\n  </head>`);
}

/** Every file of the export, as the site's addresses: /assets/… */
export function filesOf(folder) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => `/${path.relative(folder, path.join(entry.parentPath, entry.name))}`)
    .map((file) => file.replaceAll(path.sep, '/'))
    .sort();
}

function compress(file) {
  const bytes = readFileSync(file);
  const small = brotliCompressSync(bytes, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
    },
  });
  writeFileSync(`${file}.br`, small);
}

function node(...args) {
  const { status } = spawnSync(process.execPath, args, {
    cwd: app,
    stdio: 'inherit',
    env: { ...process.env, SPORTSPARK_ENV: 'browser', CI: 'true', EXPO_NO_TELEMETRY: '1' },
  });
  if (status !== 0) process.exit(status ?? 1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const out = path.resolve(process.argv[2] ?? 'dist-web');
  rmSync(out, { recursive: true, force: true });
  node(
    path.join(app, 'node_modules/expo/bin/cli'),
    ...['export', '--platform', 'web', '--clear', '--output-dir', out],
  );
  node(path.join(app, 'scripts/check-release-bundle.mjs'), out);
  const page = path.join(out, 'index.html');
  const files = filesOf(out);
  const html = withConnectPolicy(readFileSync(page, 'utf8'), process.env.SPORTSPARK_AUTH_ISSUER);
  writeFileSync(page, withFirstFiles(html, files));
  for (const file of files.filter((name) => name.endsWith('.js'))) compress(path.join(out, file));
  // The export tool's own notes, which nobody needs to read on the web.
  rmSync(path.join(out, 'metadata.json'), { force: true });
  console.log(`The browser app is in ${out}.`);
}
