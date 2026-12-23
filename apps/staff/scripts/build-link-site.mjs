// The web side of the customer app's links (SCR-C-39, §4.13; docs/runbooks/app-release.md):
//
//   node scripts/build-link-site.mjs <folder a web server publishes>
//
// writes link/ (the page for people whose phone did not open the app) and, once the store
// identifiers are known, the two files the phone systems read to let the app open the links:
// .well-known/apple-app-site-association and .well-known/assetlinks.json. `pnpm build` runs it into
// the staff site; any other https host works as well, run it into an empty folder and publish that.
//
// The same values the app is built with decide what is written:
//   SPORTSPARK_IOS_BUNDLE_ID, SPORTSPARK_APPLE_TEAM_ID                  (iPhone)
//   SPORTSPARK_ANDROID_PACKAGE, SPORTSPARK_ANDROID_CERT_FINGERPRINTS    (Android)
//   SPORTSPARK_IOS_STORE_URL, SPORTSPARK_ANDROID_STORE_URL              (the "Get the app" buttons)
//   SPORTSPARK_SUPPORT_PHONE, SPORTSPARK_SUPPORT_EMAIL                  (who to ask)
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SOURCE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../link-site');
/** The app opens this folder's addresses and nothing else on the host. */
const APP_PATHS = ['/link', '/link/*'];

const value = (env, name) => env[name]?.trim() ?? '';
const list = (text) =>
  text
    .split(',')
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);

/** What is half set or of the wrong form; empty when every value given can be used. */
export function linkSiteProblems(env) {
  const problems = [];
  const alone = (name, other) => {
    if (!value(env, other)) problems.push(`${name} is set without ${other}: both are needed`);
  };
  if (value(env, 'SPORTSPARK_APPLE_TEAM_ID')) {
    alone('SPORTSPARK_APPLE_TEAM_ID', 'SPORTSPARK_IOS_BUNDLE_ID');
    if (!/^[A-Z0-9]{10}$/.test(value(env, 'SPORTSPARK_APPLE_TEAM_ID'))) {
      problems.push('SPORTSPARK_APPLE_TEAM_ID must be the 10 letters and digits Apple shows');
    }
  }
  if (value(env, 'SPORTSPARK_ANDROID_CERT_FINGERPRINTS')) {
    alone('SPORTSPARK_ANDROID_CERT_FINGERPRINTS', 'SPORTSPARK_ANDROID_PACKAGE');
    for (const print of list(value(env, 'SPORTSPARK_ANDROID_CERT_FINGERPRINTS'))) {
      if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(print)) {
        problems.push(
          'SPORTSPARK_ANDROID_CERT_FINGERPRINTS must be SHA-256 fingerprints (32 pairs with colons), separated by commas',
        );
        break;
      }
    }
  }
  for (const name of ['SPORTSPARK_IOS_STORE_URL', 'SPORTSPARK_ANDROID_STORE_URL']) {
    if (value(env, name) && !/^https:\/\/[^\s"<>]+$/.test(value(env, name))) {
      problems.push(`${name} must be an https address`);
    }
  }
  return problems;
}

/** Apple's file: which app may open which addresses of this host. Null until the team is known. */
export function appleAppSiteAssociation(env) {
  const team = value(env, 'SPORTSPARK_APPLE_TEAM_ID');
  const bundle = value(env, 'SPORTSPARK_IOS_BUNDLE_ID');
  if (!team || !bundle) return null;
  return {
    applinks: {
      details: [
        { appIDs: [`${team}.${bundle}`], components: APP_PATHS.map((match) => ({ '/': match })) },
      ],
    },
  };
}

/** Android's file: the app that may open this host's links, by its signing certificates. */
export function androidAssetLinks(env) {
  const packageName = value(env, 'SPORTSPARK_ANDROID_PACKAGE');
  const fingerprints = list(value(env, 'SPORTSPARK_ANDROID_CERT_FINGERPRINTS'));
  if (!packageName || fingerprints.length === 0) return null;
  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

const escape = (text) =>
  text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

export function page(env) {
  const stores = [
    ['SPORTSPARK_IOS_STORE_URL', 'Get it for iPhone'],
    ['SPORTSPARK_ANDROID_STORE_URL', 'Get it for Android'],
  ]
    .filter(([name]) => value(env, name))
    .map(
      ([name, label]) => `<a class="button quiet" href="${escape(value(env, name))}">${label}</a>`,
    );
  const phone = value(env, 'SPORTSPARK_SUPPORT_PHONE');
  const email = value(env, 'SPORTSPARK_SUPPORT_EMAIL');
  const ask = [
    phone ? `<a href="tel:${escape(phone.replace(/[^\d+]/g, ''))}">call ${escape(phone)}</a>` : '',
    email ? `<a href="mailto:${escape(email)}">write to ${escape(email)}</a>` : '',
  ].filter(Boolean);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="robots" content="noindex" />
    <meta name="theme-color" content="#0c2219" />
    <title>Open in the Sportspark app</title>
    <link rel="icon" href="/link/mark.svg" type="image/svg+xml" />
    <link rel="stylesheet" href="/link/link.css" />
    <script src="/link/link.js" defer></script>
  </head>
  <body>
    <main>
      <img class="mark" src="/link/mark.svg" alt="" />
      <h1 id="title">Open this in the Sportspark app</h1>
      <p class="lead" id="lead">This link opens in the app on your phone.</p>
      <a class="button" id="open" href="#" hidden>Open in the app</a>
      <noscript>
        <p>Turn on JavaScript for this page, or copy its whole address and paste it in the app.</p>
      </noscript>
      <section>
        <h2>If you do not have the app yet</h2>
        ${
          stores.length > 0
            ? `${stores.join('\n        ')}
        <p id="back" hidden>Then come back to this page and choose “Open in the app”.</p>`
            : '<p>Ask the person who sent you this link, or the front desk, how to get the app.</p>'
        }
        <p id="invited" hidden>
          You can also sign in with the email address or phone number the invitation was sent to: it
          is waiting in the app under You, then Invitations.
        </p>
      </section>
      <section id="copying" hidden>
        <h2>If the button does nothing</h2>
        <ol>
          <li>Copy the link.</li>
          <li>
            In the app, sign in and open You, then Invitations. Still setting up your account? Choose
            “I have a link” there.
          </li>
          <li>Paste it under “Have a link?”.</li>
        </ol>
        <button class="button quiet" id="copy" type="button">Copy the link</button>
        <p class="small" id="copied" role="status"></p>
        <p class="small">It is meant for you: do not pass it on.</p>
      </section>
${ask.length > 0 ? `      <p class="small help">Need help? You can ${ask.join(' or ')}.</p>\n` : ''}    </main>
  </body>
</html>
`;
}

/** Writes everything into `outDir`; returns the files, relative to it. */
export function buildLinkSite(outDir, env) {
  const written = [];
  const write = (file, text) => {
    mkdirSync(path.dirname(path.join(outDir, file)), { recursive: true });
    writeFileSync(path.join(outDir, file), text);
    written.push(file);
  };
  write('link/index.html', page(env));
  for (const file of ['link.css', 'link.js', 'mark.svg']) {
    copyFileSync(path.join(SOURCE, file), path.join(outDir, 'link', file));
    written.push(`link/${file}`);
  }
  const apple = appleAppSiteAssociation(env);
  if (apple) write('.well-known/apple-app-site-association', `${JSON.stringify(apple, null, 2)}\n`);
  const android = androidAssetLinks(env);
  if (android) write('.well-known/assetlinks.json', `${JSON.stringify(android, null, 2)}\n`);
  return written;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const outDir = path.resolve(process.argv[2] ?? 'dist');
  const problems = linkSiteProblems(process.env);
  if (problems.length > 0) {
    console.error(`The link page was not written:\n  ${problems.join('\n  ')}`);
    process.exit(1);
  }
  const written = buildLinkSite(outDir, process.env);
  console.log(`Link page written: ${written.join(', ')}.`);
  for (const [phone, file, names] of [
    [
      'iPhones',
      '.well-known/apple-app-site-association',
      'SPORTSPARK_APPLE_TEAM_ID and SPORTSPARK_IOS_BUNDLE_ID',
    ],
    [
      'Android phones',
      '.well-known/assetlinks.json',
      'SPORTSPARK_ANDROID_PACKAGE and SPORTSPARK_ANDROID_CERT_FINGERPRINTS',
    ],
  ]) {
    if (!written.includes(file)) {
      console.log(`On ${phone} links open this page, not the app, until ${names} are set.`);
    }
  }
}
