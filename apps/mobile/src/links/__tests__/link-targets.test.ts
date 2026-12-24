/**
 * SCR-C-39 safe deep-link destinations (§4.13, SPK-UX-001 "Verified links"): links are parsed
 * against a closed list, ids must be UUIDs, tokens have the contract's form, and every URL the
 * operating system hands the app is rewritten to Home or the link landing.
 */
import {
  clearLinkSecrets,
  forgetLinkSecret,
  forgetLinkSecretIfUnchanged,
  holdLinkSecret,
  readLinkSecret,
} from '../link-secrets';
import {
  buildAppLink,
  pastedInvitationPath,
  readPastedLink,
  resolveLinkParams,
  safeSystemPath,
} from '../link-targets';
import { redirectSystemPath } from '../native-intent';

const ID = '0192f1a0-0000-7000-8000-00000000c001';
const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd';

describe('resolveLinkParams (§4.13 closed list of destinations)', () => {
  it('accepts each supported destination with well-formed parts', () => {
    expect(resolveLinkParams({ to: 'invitation', id: ID, token: TOKEN })).toEqual({
      kind: 'target',
      target: { to: 'invitation', id: ID, token: TOKEN },
    });
    expect(
      resolveLinkParams({ to: 'team-invitation', id: ID.toUpperCase(), token: TOKEN }),
    ).toEqual({ kind: 'target', target: { to: 'team-invitation', id: ID, token: TOKEN } });
    expect(resolveLinkParams({ to: 'claim', token: TOKEN })).toEqual({
      kind: 'target',
      target: { to: 'claim', token: TOKEN },
    });
    expect(resolveLinkParams({ to: 'operation', id: ID })).toEqual({
      kind: 'target',
      target: { to: 'operation', id: ID },
    });
    for (const to of ['invitations', 'inbox', 'account', 'family', 'preferences'] as const) {
      expect(resolveLinkParams({ to })).toEqual({ kind: 'target', target: { to } });
    }
  });

  it('treats a missing or badly formed part as a malformed link (validation failure)', () => {
    expect(resolveLinkParams({})).toEqual({ kind: 'malformed' });
    expect(resolveLinkParams({ to: 'invitation', id: 'not-a-uuid', token: TOKEN })).toEqual({
      kind: 'malformed',
    });
    expect(resolveLinkParams({ to: 'invitation', id: ID, token: 'short' })).toEqual({
      kind: 'malformed',
    });
    expect(resolveLinkParams({ to: 'claim', token: '<script>alert(1)</script>xxxxxxx' })).toEqual({
      kind: 'malformed',
    });
    expect(resolveLinkParams({ to: 'operation', id: [ID, ID] })).toEqual({ kind: 'malformed' });
  });

  it('refuses destinations outside the list, and ignores extra parameters', () => {
    expect(resolveLinkParams({ to: 'payments' })).toEqual({ kind: 'unsupported' });
    expect(resolveLinkParams({ to: 'https://evil.example' })).toEqual({ kind: 'unsupported' });
    expect(resolveLinkParams({ problem: 'unsupported' })).toEqual({ kind: 'unsupported' });
    expect(resolveLinkParams({ to: 'inbox', redirect: 'https://evil.example' })).toEqual({
      kind: 'target',
      target: { to: 'inbox' },
    });
  });
});

describe('safeSystemPath (+native-intent, §4.13)', () => {
  const prod = { development: false };

  it('sends app-scheme links to the link landing with their query', () => {
    expect(safeSystemPath('sportspark://link?to=inbox', prod)).toBe('/link?to=inbox');
    expect(safeSystemPath('sportspark:///link?to=family', prod)).toBe('/link?to=family');
    expect(
      safeSystemPath('https://app.example/link?to=preferences', {
        ...prod,
        verifiedHosts: ['app.example'],
      }),
    ).toBe('/link?to=preferences');
  });

  it('routes every scheme form through the closed list (no bypass without "//")', () => {
    expect(safeSystemPath('sportspark:/recovery', prod)).toBe('/link?problem=unsupported');
    expect(safeSystemPath('sportspark:family', prod)).toBe('/link?problem=unsupported');
    expect(safeSystemPath(`sportspark:invitations/${ID}?type=team`, prod)).toBe(
      '/link?problem=unsupported',
    );
    expect(safeSystemPath('SPORTSPARK:/link?to=inbox', prod)).toBe('/link?to=inbox');
    expect(safeSystemPath('sportspark:link?to=inbox', prod)).toBe('/link?to=inbox');
    expect(safeSystemPath('family', prod)).toBe('/link?problem=unsupported');
    expect(safeSystemPath('//evil.example/link', prod)).toBe('/link?problem=unsupported');
  });

  it('the identity provider return address opens only the sign-in screen, and never carries its code or state to a route (DEC-018)', () => {
    expect(safeSystemPath('sportspark://sign-in?code=abc&state=xyz', prod)).toBe('/sign-in');
    expect(safeSystemPath('sportspark://sign-in', prod)).toBe('/sign-in');
    expect(safeSystemPath('sportspark:/sign-in/?error=access_denied&state=xyz', prod)).toBe(
      '/sign-in',
    );
    // Only the app's own scheme returns there: a web link with that path is not a sign-in return.
    expect(
      safeSystemPath('https://app.example/sign-in?code=abc', {
        ...prod,
        verifiedHosts: ['app.example'],
      }),
    ).toBe('/link?problem=unsupported');
    expect(safeSystemPath('sportspark://sign-in/callback?code=abc', prod)).toBe(
      '/link?problem=unsupported',
    );
  });

  it('opens no https link in a release build until verified-link domains are configured (DEC-061)', () => {
    expect(safeSystemPath('https://evil.example/link?to=family', prod)).toBe(
      '/link?problem=unsupported',
    );
    expect(
      safeSystemPath('https://evil.example/link?to=family', {
        ...prod,
        verifiedHosts: ['app.example'],
      }),
    ).toBe('/link?problem=unsupported');
    expect(safeSystemPath('https:link?to=family', prod)).toBe('/link?problem=unsupported');
  });

  it('opens Home for the bare scheme and refuses every other route from outside the app', () => {
    expect(safeSystemPath('sportspark://', prod)).toBe('/');
    expect(safeSystemPath('sportspark://recovery', prod)).toBe('/link?problem=unsupported');
    expect(safeSystemPath('sportspark://payments/123', prod)).toBe('/link?problem=unsupported');
    expect(safeSystemPath('javascript://alert(1)', prod)).toBe('/link?problem=unsupported');
    expect(safeSystemPath('file:///etc/passwd', prod)).toBe('/link?problem=unsupported');
  });

  it('accepts development-server URLs only in development builds', () => {
    const url = 'exp://192.168.1.10:8081/--/link?to=inbox';
    expect(safeSystemPath(url, { development: true })).toBe('/link?to=inbox');
    expect(safeSystemPath('exp://192.168.1.10:8081', { development: true })).toBe('/');
    expect(safeSystemPath(url, prod)).toBe('/link?problem=unsupported');
  });

  it('leaves bare in-app paths to the router (its unknown-path screen is "Link not available")', () => {
    expect(safeSystemPath('/discover', prod)).toBe('/discover');
  });

  it('round-trips a shared invitation link to the landing without changing the token', () => {
    const link = buildAppLink({ to: 'invitation', id: ID, token: TOKEN });
    expect(link).toBe(`sportspark://link?to=invitation&id=${ID}&token=${TOKEN}`);
    const path = safeSystemPath(link, prod);
    const query = Object.fromEntries(new URLSearchParams(path.split('?')[1]));
    expect(resolveLinkParams(query)).toEqual({
      kind: 'target',
      target: { to: 'invitation', id: ID, token: TOKEN },
    });
  });

  it('§4.14: a web link keeps its code after the "#", and the app reads it back from there', () => {
    const link = buildAppLink({ to: 'team-invitation', id: ID, token: TOKEN }, 'links.example.org');
    expect(link).toBe(`https://links.example.org/link/?to=team-invitation&id=${ID}#token=${TOKEN}`);
    const hosts = { ...prod, verifiedHosts: ['links.example.org'] };
    const path = safeSystemPath(link, hosts);
    expect(path).toBe(`/link?to=team-invitation&id=${ID}&token=${TOKEN}`);
    const query = Object.fromEntries(new URLSearchParams(path.split('?')[1]));
    expect(resolveLinkParams(query)).toEqual({
      kind: 'target',
      target: { to: 'team-invitation', id: ID, token: TOKEN },
    });
    // Nothing but a well-formed code is taken from there, and never over one in the query.
    expect(safeSystemPath('https://links.example.org/link/?to=inbox#to=claim&token=x', hosts)).toBe(
      '/link?to=inbox',
    );
    expect(
      safeSystemPath(`https://links.example.org/link?to=claim&token=a#token=${TOKEN}`, hosts),
    ).toBe('/link?to=claim&token=a');
  });

  it('redirectSystemPath never throws on hostile input', () => {
    expect(() => redirectSystemPath({ path: '\u0000://￿', initial: true })).not.toThrow();
    expect(redirectSystemPath({ path: 'sportspark://link?to=inbox', initial: false })).toBe(
      '/link?to=inbox',
    );
  });
});

describe('readPastedLink ("Have a link?", SCR-C-17, SPK-IAM-004)', () => {
  const target = { to: 'invitation', id: ID, token: TOKEN } as const;

  it('finds either form of link in the whole message it came in', () => {
    for (const host of [null, 'links.example.org']) {
      const link = buildAppLink(target, host);
      for (const text of [
        link,
        `  ${link}\n`,
        `You are invited. Open this link to answer: ${link}\n\nIf it does not open, install the app.`,
        `Here it is (${link}).`,
        `See https://example.org/news first, then ${link}, thanks`,
      ]) {
        expect(readPastedLink(text)).toEqual({ kind: 'target', target });
      }
    }
  });

  it('keeps to the closed list of targets, and says when there is no link', () => {
    expect(readPastedLink('')).toEqual({ kind: 'malformed' });
    expect(readPastedLink(TOKEN)).toEqual({ kind: 'malformed' });
    expect(readPastedLink('https://links.example.org/payments/1').kind).toBe('unsupported');
    expect(readPastedLink('sportspark://sign-in?code=abc').kind).not.toBe('target');
    expect(readPastedLink(`https://links.example.org/link/?to=invitation&id=${ID}`)).toEqual({
      kind: 'malformed',
    });
  });
});

describe('an invitation link pasted where a claim code is asked for (SCR-C-01, SPK-IAM-004)', () => {
  it('leads to the landing for either form of link, alone or inside its message', () => {
    for (const to of ['invitation', 'team-invitation'] as const) {
      for (const host of [null, 'links.example.org']) {
        const link = buildAppLink({ to, id: ID, token: TOKEN }, host);
        for (const text of [link, `You are invited. Open this link to answer: ${link}`]) {
          expect(pastedInvitationPath(text)).toBe(`/link?to=${to}&id=${ID}&token=${TOKEN}`);
        }
      }
    }
  });

  it('leaves a claim code, a claim link and any other text to the claim form', () => {
    for (const text of [
      '',
      TOKEN,
      buildAppLink({ to: 'claim', token: TOKEN }, 'links.example.org'),
      buildAppLink({ to: 'inbox' }, null),
      'https://links.example.org/payments/1',
    ]) {
      expect(pastedInvitationPath(text)).toBeNull();
    }
  });
});

describe('the identity provider’s return address (§4.14, SCR-C-01)', () => {
  const RETURN = 'sportspark://sign-in?code=the-code&state=the-state';

  it('opens sign-in without the code or state when it starts the app', () => {
    expect(redirectSystemPath({ path: RETURN, initial: true })).toBe('/sign-in');
  });

  it('opens no second sign-in screen while the sign-in that asked for it is waiting', () => {
    expect(redirectSystemPath({ path: RETURN, initial: false })).toBe('');
  });
});

describe('the way back from the card page (§4.11, SPK-PAY-007)', () => {
  const RETURN = 'sportspark://payment-return?session=x&result=paid';

  it('says nothing about a payment: a running app stays where it is, a start from it opens the payments', () => {
    expect(redirectSystemPath({ path: RETURN, initial: false })).toBe('');
    expect(redirectSystemPath({ path: RETURN, initial: true })).toBe('/payments');
    expect(redirectSystemPath({ path: 'sportspark:/payment-return/', initial: true })).toBe(
      '/payments',
    );
  });

  it('only the app’s own scheme returns there, and the app’s own links to the payments still open', () => {
    expect(
      safeSystemPath('https://app.example/payment-return', {
        development: false,
        verifiedHosts: ['app.example'],
      }),
    ).toBe('/link?problem=unsupported');
    expect(redirectSystemPath({ path: '/payments', initial: false })).toBe('/payments');
  });
});

describe('link secrets (§4.14: tokens in memory only)', () => {
  afterEach(clearLinkSecrets);

  it('holds a token per invitation until it is used', () => {
    holdLinkSecret('invitation', TOKEN, ID);
    expect(readLinkSecret('invitation', ID)).toBe(TOKEN);
    expect(readLinkSecret('team-invitation', ID)).toBeNull();
    forgetLinkSecret('invitation', ID);
    expect(readLinkSecret('invitation', ID)).toBeNull();
  });

  it('forgets a finished link only while no newer one replaced it', () => {
    holdLinkSecret('claim', TOKEN);
    forgetLinkSecretIfUnchanged('claim', 'an-older-token');
    expect(readLinkSecret('claim')).toBe(TOKEN);
    forgetLinkSecretIfUnchanged('claim', TOKEN);
    expect(readLinkSecret('claim')).toBeNull();
  });
});
