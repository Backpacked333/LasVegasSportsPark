// Where the built page may send data (§4.14, SPK-UX-014). The web server's own policy cannot name
// the sign-in service, which differs per build, so it allows any https address. A build that signs
// people in on its own page (VITE_SIGN_IN_PAGE=own) says more: a second policy in the page names the
// API and the sign-in service, down to its path, and a browser keeps to both. A password typed here
// can go nowhere else. Another provider's calls may use hosts only the provider names, so a build
// that sends people to the provider's page keeps the server's policy alone.

/** The `connect-src` policy of the page, or null when the build has none. */
export function connectPolicy(env) {
  const value = (name) => env[name]?.trim() ?? '';
  if (value('VITE_SIGN_IN_PAGE') !== 'own' || !value('VITE_AUTH_ISSUER')) return null;
  const below = (address) => `${address.replace(/\/+$/, '')}/`;
  const api = value('VITE_API_BASE_URL');
  const places = [
    "'self'",
    ...(/^https:\/\//.test(api) ? [below(api)] : []),
    below(value('VITE_AUTH_ISSUER')),
  ];
  return `connect-src ${places.join(' ')}`;
}

/** The policies a page carries itself, as a browser reads them. */
export function pagePolicies(html) {
  return [...html.matchAll(/<meta\s[^>]*http-equiv="Content-Security-Policy"[^>]*>/gi)].map(
    ([tag]) => /\scontent="([^"]*)"/i.exec(tag)?.[1].replaceAll('&#39;', "'") ?? '',
  );
}
