/**
 * SCR-C-39, §4.13, DEC-061: the web side of the customer app's links, written into the published
 * site by scripts/build-link-site.mjs: the page people without the app see, and the two files the
 * phone systems read before they let the app open a link.
 */
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appLink } from '@sportspark/api-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  androidAssetLinks,
  appleAppSiteAssociation,
  buildLinkSite,
  deletionPage,
  linkSiteProblems,
  page,
} from '../../scripts/build-link-site.mjs';

const staff = path.resolve(__dirname, '../..');
const FINGERPRINT = Array.from({ length: 32 }, () => 'AB').join(':');
const COMPLETE = {
  SPORTSPARK_APPLE_TEAM_ID: 'ABCDE12345',
  SPORTSPARK_IOS_BUNDLE_ID: 'org.example.app',
  SPORTSPARK_ANDROID_PACKAGE: 'org.example.app',
  SPORTSPARK_ANDROID_CERT_FINGERPRINTS: `${FINGERPRINT.toLowerCase()}, ${FINGERPRINT}`,
  SPORTSPARK_IOS_STORE_URL: 'https://apps.example.org/ios',
  SPORTSPARK_SUPPORT_PHONE: '+1 702 555 0100',
};

const build = (env: Record<string, string>) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'spk-links-'));
  return { dir, files: buildLinkSite(dir, env) };
};

describe('the files that let the app open links (DEC-061)', () => {
  it('names the app, and only the link page of the host', () => {
    expect(appleAppSiteAssociation(COMPLETE)).toEqual({
      applinks: {
        details: [
          {
            appIDs: ['ABCDE12345.org.example.app'],
            components: [{ '/': '/link' }, { '/': '/link/*' }],
          },
        ],
      },
    });
    expect(androidAssetLinks(COMPLETE)).toEqual([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'org.example.app',
          sha256_cert_fingerprints: [FINGERPRINT, FINGERPRINT],
        },
      },
    ]);
  });

  it('are written where the phones look, and not at all while an identifier is unknown', () => {
    const complete = build(COMPLETE);
    for (const file of ['apple-app-site-association', 'assetlinks.json']) {
      expect(() =>
        JSON.parse(readFileSync(path.join(complete.dir, '.well-known', file), 'utf8')),
      ).not.toThrow();
    }
    const early = build({});
    expect(early.files).toEqual([
      'link/index.html',
      'delete-account/index.html',
      'link/link.css',
      'link/link.js',
      'link/mark.svg',
    ]);
    expect(existsSync(path.join(early.dir, '.well-known'))).toBe(false);
  });

  it('refuses half a pair and values of the wrong form, naming them', () => {
    expect(linkSiteProblems({})).toEqual([]);
    expect(linkSiteProblems(COMPLETE)).toEqual([]);
    expect(linkSiteProblems({ SPORTSPARK_APPLE_TEAM_ID: 'ABCDE12345' })).toEqual([
      expect.stringMatching(/without SPORTSPARK_IOS_BUNDLE_ID/),
    ]);
    expect(
      linkSiteProblems({
        ...COMPLETE,
        SPORTSPARK_APPLE_TEAM_ID: 'My Team',
        SPORTSPARK_ANDROID_CERT_FINGERPRINTS: 'AB:CD',
        SPORTSPARK_IOS_STORE_URL: 'javascript:alert(1)',
      }),
    ).toHaveLength(3);
  });

  it('a static host answers a missing one with 404, never with the staff page', () => {
    const site = JSON.parse(readFileSync(path.join(staff, 'vercel.json'), 'utf8')) as {
      rewrites: { source: string }[];
    };
    const rewritten = new RegExp(`^${site.rewrites[0]?.source ?? ''}$`);
    expect(rewritten.test('/schedule/today')).toBe(true);
    expect(rewritten.test('/.well-known/assetlinks.json')).toBe(false);
  });
});

describe('the page that says how to have an account deleted (§4.14)', () => {
  const show = (env: Record<string, string>) => {
    document.body.innerHTML = new DOMParser().parseFromString(
      deletionPage(env),
      'text/html',
    ).body.innerHTML;
    return (document.body.textContent ?? '').replace(/\s+/g, ' ');
  };
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('names the app, the ways to ask with and without it, how long it takes, and what is kept', () => {
    const text = show({ ...COMPLETE, SPORTSPARK_SUPPORT_EMAIL: 'desk@example.org' });
    expect(text).toContain('Delete your Sportspark account');
    expect(document.querySelector('#without-the-app a[href="tel:+17025550100"]')).not.toBeNull();
    expect(
      document.querySelector('#without-the-app a[href="mailto:desk@example.org"]'),
    ).not.toBeNull();
    expect(document.getElementById('in-the-app')).toHaveTextContent('choose “Delete my account”');
    expect(text).toContain('We delete it within 30 days and email you when it is done.');
    expect(document.getElementById('what-is-kept')).toHaveTextContent('Payment records: 7 years');
    // The later of the two dates, and the names stay in what was signed.
    expect(document.getElementById('what-is-kept')).toHaveTextContent(
      'Signed waivers and injury reports, with the names in them: at least 7 years, and for a child also until they turn 21.',
    );
  });

  it('follows the periods the API is set to, and shows no empty link', () => {
    const text = show({
      IDENTITY_PRIVACY_REQUEST_DAYS: '14',
      IDENTITY_PAYMENT_RECORDS_KEPT_YEARS: '6',
      IDENTITY_FORMS_KEPT_UNTIL_AGE: '20',
    });
    expect(text).toContain('We delete it within 14 days');
    expect(text).toContain('Payment records: 6 years');
    expect(text).toContain('at least 6 years, and for a child also until they turn 20');
    expect(text).toContain('Ask at the front desk. Say that you want');
    expect(document.querySelectorAll('a')).toHaveLength(0);
    show({ SPORTSPARK_PRIVACY_URL: 'https://example.org/privacy' });
    expect(document.querySelector('a[href="https://example.org/privacy"]')).toHaveTextContent(
      'Privacy notice',
    );
    expect(linkSiteProblems({ IDENTITY_PRIVACY_REQUEST_DAYS: 'soon' })).toEqual([
      'IDENTITY_PRIVACY_REQUEST_DAYS must be a whole number',
    ]);
  });

  it('is not an address an installed app takes over', () => {
    const taken = appleAppSiteAssociation(COMPLETE)!.applinks.details.flatMap((d) =>
      d.components.map((c) => c['/']!),
    );
    expect(taken).toContain('/link/*');
    expect(taken.some((match) => '/delete-account/'.startsWith(match.replace('*', '')))).toBe(
      false,
    );
  });
});

describe('the page for people whose phone did not open the app (SCR-C-39)', () => {
  const ID = '0192f1a0-0000-7000-8000-00000000c001';
  const TOKEN = 'AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd';
  const script = readFileSync(path.join(staff, 'link-site/link.js'), 'utf8');

  function open(address: string, env: Record<string, string> = {}) {
    const url = new URL(address);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
    document.body.innerHTML = new DOMParser().parseFromString(
      page(env),
      'text/html',
    ).body.innerHTML;
    window.eval(script);
    const shown = (id: string) => !(document.getElementById(id) as HTMLElement).hidden;
    return { shown, text: () => document.body.textContent ?? '' };
  }

  afterEach(() => {
    document.body.innerHTML = '';
    window.history.replaceState(null, '', '/');
    vi.unstubAllGlobals();
  });

  it('hands the target and its code to the app, and sends nothing anywhere (§4.14)', () => {
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    const target = { to: 'team-invitation', id: ID, token: TOKEN };
    const { shown } = open(appLink(target, 'links.example.org'));
    expect(document.getElementById('open')).toHaveAttribute('href', appLink(target, null));
    expect(document.getElementById('title')).toHaveTextContent('You are invited to join a team');
    expect(shown('open') && shown('invited') && shown('copying')).toBe(true);
    expect(fetched).not.toHaveBeenCalled();
  });

  it('points to "Open in the app" only when the page has that button', () => {
    const named = appLink({ to: 'claim', token: TOKEN }, 'links.example.org');
    expect(open(named, COMPLETE).shown('back')).toBe(true);
    const incomplete = open('https://links.example.org/link', COMPLETE);
    expect(document.getElementById('title')).toHaveTextContent('This link is incomplete');
    expect(incomplete.shown('open') || incomplete.shown('back')).toBe(false);
  });

  it('copies the link as it is, to paste in the app', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    open(appLink({ to: 'invitation', id: ID, token: TOKEN }, 'links.example.org'));
    (document.getElementById('copy') as HTMLButtonElement).click();
    await vi.waitFor(() => expect(document.getElementById('copied')).toHaveTextContent('Copied.'));
    expect(writeText).toHaveBeenCalledWith(window.location.href);
    expect(window.location.href).toContain(`#token=${TOKEN}`);
  });

  it('a link without a code offers the app only; a broken one says so', () => {
    const activity = open(appLink({ to: 'activity', id: ID }, 'links.example.org'));
    expect(activity.shown('open')).toBe(true);
    expect(activity.shown('copying') || activity.shown('invited')).toBe(false);
    const broken = open('https://links.example.org/link/?to=%3Cscript%3E');
    expect(broken.shown('open')).toBe(false);
    expect(document.getElementById('title')).toHaveTextContent('This link is incomplete');
  });

  it('offers the stores and a person to ask only where the build names them', () => {
    const { text } = open('https://links.example.org/link/?to=inbox', COMPLETE);
    expect(document.querySelector('a[href="https://apps.example.org/ios"]')).toHaveTextContent(
      'Get it for iPhone',
    );
    expect(document.querySelector('a[href="tel:+17025550100"]')).toHaveTextContent(
      'call +1 702 555 0100',
    );
    expect(text()).not.toContain('Get it for Android');
    expect(open('https://links.example.org/link/?to=inbox').text()).toContain('how to get the app');
  });

  it('shows the same mark as the app (assets/icon/mark.svg there)', () => {
    expect(readFileSync(path.join(staff, 'link-site/mark.svg'), 'utf8')).toBe(
      readFileSync(path.join(staff, '../mobile/assets/icon/mark.svg'), 'utf8'),
    );
  });
});
