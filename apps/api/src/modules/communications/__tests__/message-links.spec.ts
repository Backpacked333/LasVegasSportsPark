import { newId, systemPrincipal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { MessageLinks } from '../services/message-links';
import type { ComposeInput } from '../services/notifications.service';
import {
  attemptsOf,
  composeAndDispatch,
  deliverQueued,
  fakeProviders,
  type FakeProviders,
} from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

const BASE = 'https://api.fields.example.test';
const ADDRESS = '1 Field Road, Las Vegas, NV 89101';
const STAFF_SITE = 'https://staff.fields.example.test';
const LINKS = { PUBLIC_LINK_BASE_URL: `${BASE}/`, PUBLIC_LINK_SECRET: 'l'.repeat(40) };
const STAFF = { IDENTITY_STAFF_SITE_URL: STAFF_SITE };

const app = (env: NodeJS.ProcessEnv) =>
  createTestApp({
    configure: withDeclaredPortDoubles,
    imports: [CommunicationsModule],
    principalResolver: 'module',
    clockStart: '2026-11-02T18:00:00Z',
    env,
  });

/**
 * What a message points at: the two public pages, and promotional email that a person asked for
 * and can stop with one press (SPK-COMMS-001, SPK-COMMS-007, §4.13, §4.14).
 */
describe('message links and promotional email (SPK-COMMS-001, SPK-COMMS-007)', () => {
  let t: TestApp;
  let fakes: FakeProviders;

  beforeAll(async () => {
    t = await app({ ...LINKS, ...STAFF, COMMUNICATIONS_POSTAL_ADDRESS: ADDRESS });
    fakes = fakeProviders(t.app);
  });
  beforeEach(() => fakes.email.reset());
  afterAll(async () => {
    await t.close();
  });

  async function customer(ctx: TestApp = t): Promise<string> {
    const personId = await createPersonFixture(ctx, { kind: 'adult' });
    await createAccountFixture(ctx, { personId });
    await createContactPointFixture(ctx, {
      personId,
      kind: 'email',
      value: `${personId}@example.test`,
      verified: true,
    });
    return personId;
  }
  const choose = async (personId: string, enabled: boolean, ctx: TestApp = t) =>
    ctx.http
      .patch('/v1/me/communication-preferences')
      .set(await authHeaderForPerson(ctx, personId))
      .set('Idempotency-Key', newId())
      .send({ preferences: [{ channel: 'email', category: 'promotional', enabled }] });
  const send = async (
    personId: string,
    overrides: Partial<ComposeInput> = {},
    ctx: TestApp = t,
  ) => {
    const n = await composeAndDispatch(ctx.app, systemPrincipal(ctx.organizationId, 'test'), {
      kind: 'staff_broadcast',
      category: 'promotional',
      audience: { personIds: [personId] },
      title: 'Spring camps are open',
      body: 'Book a place for the spring break.',
      ...overrides,
    });
    await deliverQueued(ctx.app);
    return n;
  };
  const emailOf = async (notificationId: string) =>
    (await attemptsOf(t.db, t.organizationId, notificationId)).find((a) => a.channel === 'email');

  it('SPK-COMMS-007: nobody gets promotional email until they turn it on themselves', async () => {
    const personId = await customer();
    expect(await emailOf((await send(personId)).id)).toBeUndefined();
    expect((await choose(personId, true)).status).toBe(200);
    await send(personId);
    expect(fakes.email.sent).toHaveLength(1);
    const [request] = fakes.email.sent;
    expect(request).toMatchObject({ category: 'promotional', postalAddress: ADDRESS });
    expect(request!.unsubscribeUrl).toMatch(
      new RegExp(`^${BASE}/v1/unsubscribe\\?t=${request!.attemptId}\\.[\\w-]{43}$`),
    );
    // Essential email is not something to unsubscribe from.
    await send(personId, { kind: 'placement', category: 'operational' });
    expect(fakes.email.sent[1]).toMatchObject({ unsubscribeUrl: null, postalAddress: null });
  });

  it('SPK-COMMS-007: the link opens a page that changes nothing; its button turns promotional email off, once', async () => {
    const personId = await customer();
    await choose(personId, true);
    await send(personId);
    const url = new URL(fakes.email.sent[0]!.unsubscribeUrl!);
    const path = `${url.pathname}${url.search}`;

    // Mail apps and virus scanners open links: looking does nothing.
    const asked = await t.http.get(path);
    expect(asked.status).toBe(200);
    expect(asked.headers['content-type']).toMatch(/^text\/html/);
    expect(asked.headers['content-security-policy']).toMatch(/default-src 'none'/);
    expect(asked.text).toContain('Stop news emails');
    expect(asked.text).not.toContain('example.test');
    await send(personId);
    expect(fakes.email.sent).toHaveLength(2);

    // What a mail app's own "Unsubscribe" posts (RFC 8058).
    const press = () => t.http.post(path).type('form').send('List-Unsubscribe=One-Click');
    const first = await press();
    expect(first.status).toBe(200);
    expect(first.text).toContain('News emails are off');
    expect((await press()).status).toBe(200);
    await send(personId);
    expect(fakes.email.sent).toHaveLength(2);
    const stored = await t.db
      .selectFrom('communication_preferences')
      .select(['channel', 'category', 'enabled', 'source', 'revision'])
      .where('person_id', '=', personId)
      .execute();
    // One change although it was pressed twice, recorded as the person's own choice.
    expect(stored).toEqual([
      { channel: 'email', category: 'promotional', enabled: false, source: 'person', revision: 2 },
    ]);
    const audits = await t.db
      .selectFrom('audit_records')
      .select('reason')
      .where('target_type', '=', 'communication_preferences')
      .where('target_id', '=', personId)
      .orderBy('occurred_at')
      .execute();
    expect(audits.at(-1)?.reason).toMatch(/unsubscribe link/);

    // Essential email still comes, and the person can turn news back on.
    await send(personId, { kind: 'placement', category: 'operational' });
    expect(fakes.email.sent).toHaveLength(3);
    await choose(personId, true);
    await send(personId);
    expect(fakes.email.sent).toHaveLength(4);
  });

  it('SPK-COMMS-007: a link that was changed, cut off, or made for an essential notice does nothing', async () => {
    const personId = await customer();
    await choose(personId, true);
    await send(personId);
    await send(personId, { kind: 'placement', category: 'operational' });
    const [promotional, essential] = fakes.email.sent;
    const token = new URL(promotional!.unsubscribeUrl!).searchParams.get('t')!;
    const signature = token.split('.')[1]!;
    for (const bad of [
      token.slice(0, -1),
      `${essential!.attemptId}.${signature}`,
      `${newId()}.${signature}`,
      `${promotional!.attemptId}.`,
      'nonsense',
      '',
    ]) {
      for (const method of ['get', 'post'] as const) {
        const answer = await t.http[method](`/v1/unsubscribe?t=${encodeURIComponent(bad)}`);
        expect(answer.status, bad).toBe(404);
        expect(answer.text).toContain('This link does not work');
      }
    }
    expect((await t.http.post('/v1/unsubscribe')).status).toBe(404);
    await send(personId);
    expect(fakes.email.sent).toHaveLength(3);
  });

  it('SPK-COMMS-007: without a postal address no promotional email is sent, and staff see the channel as unavailable', async () => {
    const bare = await app(LINKS);
    try {
      const personId = await customer(bare);
      await choose(personId, true, bare);
      const n = await send(personId, {}, bare);
      const attempts = await attemptsOf(bare.db, bare.organizationId, n.id);
      expect(attempts.map((a) => a.channel)).toEqual(['in_app']);
      await send(personId, { kind: 'placement', category: 'operational' }, bare);
      expect(fakeProviders(bare.app).email.sent).toHaveLength(1);
    } finally {
      await bare.close();
    }
  }, 90_000);

  it('SPK-COMMS-007: promotional email also needs the address and the secret of its unsubscribe link', () => {
    const links = (config: object, postal?: string) =>
      new MessageLinks(config as never, { POSTAL_ADDRESS: postal } as never, {} as never);
    expect(links(LINKS, ADDRESS).emailAllowed('promotional')).toBe(true);
    expect(links(LINKS).emailAllowed('promotional')).toBe(false);
    for (const missing of Object.keys(LINKS)) {
      const without = links({ ...LINKS, [missing]: undefined }, ADDRESS);
      expect(without.emailAllowed('promotional'), missing).toBe(false);
      expect(without.emailAllowed('operational')).toBe(true);
      expect(without.unsubscribe(newId())).toBeNull();
    }
  });

  it('SPK-COMMS-001: a message links to an https page that hands over to the place in the app', async () => {
    const personId = await customer();
    const entry = newId();
    await send(personId, { kind: 'placement', category: 'operational' });
    // As enrollment writes it: the notice is about the offer, and names the place on the waitlist
    // (`waitlistOffer`), which is what the app opens.
    await send(personId, {
      kind: 'waitlist_offer',
      category: 'operational',
      subject: { type: 'waitlist_offer', id: newId() },
      detailsAfter: { waitlistEntryId: entry },
    });
    await send(personId, {
      kind: 'waitlist_offer',
      category: 'operational',
      subject: { type: 'waitlist_offer', id: newId() },
      detailsAfter: { waitlistEntryId: 'not-an-id' },
    });
    expect(fakes.email.sent.map((r) => [r.link, r.appLink])).toEqual([
      [`${BASE}/v1/open?to=inbox`, 'sportspark://link?to=inbox'],
      [`${BASE}/v1/open?to=waitlist&id=${entry}`, `sportspark://link?to=waitlist&id=${entry}`],
      [`${BASE}/v1/open?to=inbox`, 'sportspark://link?to=inbox'],
    ]);
    const page = await t.http.get(`/v1/open?to=waitlist&id=${entry}`);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.text).toContain(`href="sportspark://link?to=waitlist&amp;id=${entry}"`);
    expect(page.text).toContain('Open the app');
  });

  it('SPK-CAP-001: somebody invited to a team, who may have no account yet, is told how to begin', async () => {
    const page = await t.http.get('/v1/open?to=invitations');
    expect(page.status).toBe(200);
    expect(page.text).toContain('href="sportspark://link?to=invitations"');
    expect(page.text).toContain(
      'create an account with the email address the invitation was sent to',
    );
  });

  describe('SPK-UX-001, PA-23: while the browser app is on', () => {
    const PLAY = 'https://play.fields.example.test';
    let on: TestApp;
    beforeAll(async () => {
      on = await app({
        ...LINKS,
        AUTH_MODE: 'oidc',
        PROVIDER_DECISIONS: 'identity=DEC-018',
        AUTH_ISSUER: 'https://identity.example.test',
        AUTH_JWKS_URL: 'https://identity.example.test/jwks.json',
        AUTH_CUSTOMER_WEB_CLIENT_ID: 'browser-app',
        CUSTOMER_WEB: 'on',
        CUSTOMER_WEB_ORIGIN: PLAY,
      });
    });
    afterAll(async () => {
      await on.close();
    });

    it('a message leads straight into it: a phone with the app opens the app instead', () => {
      const links = on.app.get(MessageLinks);
      const id = newId();
      expect(links.open({ to: 'inbox' })).toBe(`${PLAY}/link/?to=inbox`);
      expect(links.open({ to: 'waitlist', id })).toBe(`${PLAY}/link/?to=waitlist&id=${id}`);
      // Stopping promotional email stays where it was: links already sent keep working.
      expect(links.unsubscribe(id)).toContain(`${BASE}/v1/unsubscribe?t=`);
    });

    it('a link sent before leads to the same place, with the app or without it', async () => {
      const id = newId();
      const page = await on.http.get(`/v1/open?to=activity&id=${id}`);
      expect(page.status).toBe(200);
      expect(page.text).toContain(`href="${PLAY}/link/?to=activity&amp;id=${id}"`);
      expect(page.text).toContain(`href="sportspark://link?to=activity&amp;id=${id}"`);
      expect(page.text).not.toContain('not installed');
      const damaged = await on.http.get('/v1/open?to=activity');
      expect(damaged.status).toBe(404);
      expect(damaged.text).toContain(`href="${PLAY}/link/?to=inbox"`);
    });
  });

  it('§4.13: the page opens only places on its list', async () => {
    for (const query of [
      '',
      '?to=https://evil.example.test',
      '?to=waitlist',
      '?to=waitlist&id=%22%3E%3Cscript%3E',
      '?to=inbox&to=family',
    ]) {
      const page = await t.http.get(`/v1/open${query}`);
      expect(page.status, query).toBe(404);
      expect(page.text).not.toMatch(/evil|<script/);
      expect(page.text).toContain('sportspark://link?to=inbox');
    }
  });

  it('SPK-STAFF-002: a notice about somebody’s own work leads to the staff site, never to the customer app', async () => {
    const personId = await customer();
    const subject = { type: 'assignment', id: newId() };
    for (const kind of ['assignment_offer', 'schedule_changed'] as const) {
      await send(personId, { kind, category: 'operational', subject });
    }
    expect(fakes.email.sent.map((r) => [r.link, r.appLink, r.staffLink])).toEqual([
      [null, null, `${STAFF_SITE}/workspace`],
      [null, null, `${STAFF_SITE}/workspace`],
    ]);
  });

  it('SPK-STAFF-002: a notice about a declined offer leads to the open place on the staff site', async () => {
    const id = newId();
    await send(await customer(), {
      kind: 'assignment_offer',
      category: 'operational',
      subject: { type: 'declined_assignment', id },
    });
    expect(fakes.email.sent.map((r) => [r.link, r.appLink, r.staffLink])).toEqual([
      [null, null, `${STAFF_SITE}/staff/assignments/${id}`],
    ]);
  });
});
