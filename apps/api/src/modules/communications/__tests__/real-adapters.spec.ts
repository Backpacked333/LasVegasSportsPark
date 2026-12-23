import { createHmac } from 'node:crypto';
import { newId, systemPrincipal, type Principal } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Inbox, OperationalExceptions } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
  ALL_PERMISSIONS,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import type { ComposeInput } from '../services/notifications.service';
import { addressHash } from '../services/recipient-addresses';
import { CHECK_PUSH_RECEIPTS_JOB } from '../services/push-receipt-check';
import {
  attemptsOf,
  composeAndDispatch,
  deliverQueued,
  registerPushDeviceFixture,
} from '../testing/communications-fixtures';
import { StubService } from '../testing/stub-service';
import { withDeclaredPortDoubles } from './support';

const SIGNING_KEY = Buffer.from('a-test-signing-key-0123456789abcdef');

/**
 * The real adapters selected the way a deployment selects them, talking HTTP to two servers on
 * 127.0.0.1 (never to the real services): one message per attempt whatever the service does, facts
 * instead of guesses, and nothing more to a dead address or device (SPK-COMMS-003, SPK-COMMS-004,
 * SPK-COMMS-007, §4.11, §4.12, §5.2, DEC-020).
 */
describe('email and push through the selected adapters (SPK-COMMS-004, §5.2, DEC-020)', () => {
  let t: TestApp;
  let org: string;
  let system: Principal;
  let email: StubService;
  let push: StubService;
  let counter = 0;

  beforeAll(async () => {
    email = await StubService.start(() => ({
      status: 200,
      body: { id: `mail-${(counter += 1)}` },
    }));
    push = await StubService.start((request) =>
      request.path === '/push/send'
        ? {
            status: 200,
            body: {
              data: (request.body as unknown[]).map(() => ({
                status: 'ok',
                id: `ticket-${(counter += 1)}`,
              })),
            },
          }
        : { status: 200, body: { data: {} } },
    );
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-11-02T18:00:00Z',
      env: {
        MESSAGING_EMAIL_PROVIDER: 'resend',
        MESSAGING_EMAIL_API_KEY: 're_test_key',
        MESSAGING_EMAIL_FROM: 'notices@fields.example.test',
        MESSAGING_EMAIL_REPLY_TO: 'desk@fields.example.test',
        MESSAGING_EMAIL_WEBHOOK_SECRET: `whsec_${SIGNING_KEY.toString('base64')}`,
        MESSAGING_EMAIL_API_URL: email.url,
        MESSAGING_PUSH_PROVIDER: 'expo',
        MESSAGING_PUSH_ACCESS_TOKEN: 'push-access-token',
        MESSAGING_PUSH_API_URL: push.url,
        MESSAGING_SMS_PROVIDER: 'none',
        MESSAGING_SEND_TIMEOUT_MS: '200',
        PUBLIC_LINK_BASE_URL: 'https://api.fields.example.test',
        PUBLIC_LINK_SECRET: 'l'.repeat(40),
        PROVIDER_DECISIONS: 'messaging=DEC-020',
      },
    });
    org = t.organizationId;
    system = systemPrincipal(org, 'test');
  });
  beforeEach(() => {
    email.reset();
    push.reset();
  });
  afterAll(async () => {
    await t.close();
    await email.stop();
    await push.stop();
  });

  async function person(address: string, options: { verified?: boolean } = {}): Promise<string> {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId });
    await contact(personId, address, options);
    return personId;
  }

  async function contact(
    personId: string,
    address: string,
    options: { verified?: boolean; verifiedAt?: Date } = {},
  ): Promise<void> {
    await t.db
      .insertInto('contact_points')
      .values({
        id: newId(),
        organization_id: org,
        person_id: personId,
        kind: 'email',
        value: address,
        is_primary: true,
        verified_at: options.verified === false ? null : (options.verifiedAt ?? t.clock.now()),
      })
      .execute();
  }

  const notice = (personId: string, overrides: Partial<ComposeInput> = {}) =>
    composeAndDispatch(t.app, system, {
      kind: 'placement',
      audience: { subjectPersonIds: [personId] },
      title: 'Practice moved',
      body: 'Practice is on Field 2 today.',
      facilityId: t.facilityId,
      ...overrides,
    });
  const attempt = async (notificationId: string, channel: string) =>
    (await attemptsOf(t.db, org, notificationId)).find((a) => a.channel === channel)!;
  const itemsAbout = async (attemptId: string, category = 'communications.delivery_failed') =>
    (
      await t.app
        .get(OperationalExceptions)
        .list(org, { category, affectedType: 'delivery_attempt', affectedId: attemptId })
    ).items;

  /** One webhook call, signed the way the email service signs. */
  async function webhook(
    type: string,
    a: { id: string; provider_message_id: string | null },
    data: Record<string, unknown> = {},
    options: { id?: string; key?: Buffer; organizationId?: string } = {},
  ) {
    const rawBody = JSON.stringify({
      type,
      created_at: t.clock.now().toISOString(),
      data: {
        email_id: a.provider_message_id,
        to: ['someone@example.test'],
        subject: 'Practice moved',
        tags: { delivery_attempt: a.id, organization: options.organizationId ?? org },
        ...data,
      },
    });
    const id = options.id ?? `msg_${newId()}`;
    const timestamp = String(Math.floor(t.clock.now().getTime() / 1000));
    const signature = createHmac('sha256', options.key ?? SIGNING_KEY)
      .update(`${id}.${timestamp}.${rawBody}`)
      .digest('base64');
    const response = await t.http
      .post('/v1/webhooks/messaging/resend')
      .set('content-type', 'application/json')
      .set('svix-id', id)
      .set('svix-timestamp', timestamp)
      .set('svix-signature', `v1,${signature}`)
      .send(rawBody);
    await t.app.get(Inbox).runOnce();
    return response;
  }

  it('SPK-COMMS-001: one email reaches the service, from the facility, with a link that opens in any mail app', async () => {
    const personId = await person('one@example.test');
    const n = await notice(personId);
    await deliverQueued(t.app);
    const a = await attempt(n.id, 'email');
    expect(a).toMatchObject({ provider: 'resend', status: 'provider_accepted' });
    expect(a.provider_message_id).toMatch(/^mail-/);
    expect(email.requests).toHaveLength(1);
    const facility = await t.db
      .selectFrom('facilities')
      .select('name')
      .where('id', '=', t.facilityId)
      .executeTakeFirstOrThrow();
    expect(email.requests[0]).toMatchObject({
      headers: { 'idempotency-key': a.id },
      body: {
        from: `${facility.name} <notices@fields.example.test>`,
        to: ['one@example.test'],
        reply_to: 'desk@fields.example.test',
        subject: 'Practice moved',
      },
    });
    const text = (email.requests[0]!.body as { text: string }).text;
    expect(text).toContain('https://api.fields.example.test/v1/open?to=inbox');
    expect(text).not.toContain('sportspark://');
    // The address itself is never stored with the attempt, only how to recognize it again (§4.14).
    expect(a.address_hash).toBe(addressHash('one@example.test'));
    expect(JSON.stringify(a)).not.toContain('one@example.test');
  });

  it('§4.12: a passing refusal is retried with the same idempotency key, after a growing wait, as one message', async () => {
    const personId = await person('later@example.test');
    email.next(
      { status: 429, body: { name: 'rate_limit_exceeded', message: 'Slow down.' } },
      { status: 503, body: {} },
    );
    const n = await notice(personId);
    expect(await deliverQueued(t.app)).toMatchObject({ postponed: 1 });
    expect(await attempt(n.id, 'email')).toMatchObject({
      status: 'queued',
      send_tries: 1,
      attempted_at: null,
    });
    // Not yet: nothing is sent before the wait is over.
    expect(await deliverQueued(t.app)).toMatchObject({ claimed: 0 });
    t.clock.advance(60_000);
    expect(await deliverQueued(t.app)).toMatchObject({ postponed: 1 });
    t.clock.advance(60_000);
    expect(await deliverQueued(t.app)).toMatchObject({ claimed: 0 });
    t.clock.advance(60_000);
    expect(await deliverQueued(t.app)).toMatchObject({ accepted: 1 });
    const a = await attempt(n.id, 'email');
    expect(a).toMatchObject({ status: 'provider_accepted', send_tries: 2 });
    expect(email.requests.map((r) => r.headers['idempotency-key'])).toEqual([a.id, a.id, a.id]);
    expect(await itemsAbout(a.id)).toHaveLength(0);
  });

  it('§4.12: a wait the service asks for is kept, and a service that never recovers ends as one item for the front desk', async () => {
    const personId = await person('never@example.test');
    email.next({ status: 429, headers: { 'retry-after': '900' }, body: {} });
    email.next(...Array.from({ length: 10 }, () => ({ status: 503 })));
    const n = await notice(personId);
    await deliverQueued(t.app);
    const waiting = await attempt(n.id, 'email');
    expect(new Date(waiting.ready_at ?? 0).getTime() - t.clock.now().getTime()).toBe(900_000);
    for (let i = 0; i < 10; i += 1) {
      t.clock.advance(3_600_000);
      await deliverQueued(t.app);
    }
    const a = await attempt(n.id, 'email');
    expect(a).toMatchObject({ status: 'failed', failure_code: 'PROVIDER_ERROR', send_tries: 7 });
    expect(email.requests).toHaveLength(8);
    expect(await itemsAbout(a.id)).toHaveLength(1);
  });

  it('SPK-COMMS-004: a service that does not answer in time leaves an unknown outcome and is never asked again', async () => {
    const personId = await person('silent@example.test');
    email.next('hang');
    const n = await notice(personId);
    expect(await deliverQueued(t.app)).toMatchObject({ unknown: 1 });
    const a = await attempt(n.id, 'email');
    expect(a).toMatchObject({ status: 'unknown', provider_message_id: null });
    expect(await itemsAbout(a.id, 'communications.delivery_unknown')).toHaveLength(1);
    t.clock.advance(3_600_000);
    await deliverQueued(t.app);
    expect(email.requests).toHaveLength(1);
    // The service's own report settles it.
    expect((await webhook('email.delivered', { ...a, provider_message_id: 'mail-x' })).status).toBe(
      202,
    );
    expect(await attempt(n.id, 'email')).toMatchObject({ status: 'delivered' });
  });

  it('SPK-COMMS-004: a permanent refusal is final and raises one item', async () => {
    const personId = await person('refused@example.test');
    email.next({ status: 422, body: { name: 'validation_error', message: 'No.' } });
    const n = await notice(personId);
    await deliverQueued(t.app);
    const a = await attempt(n.id, 'email');
    expect(a).toMatchObject({ status: 'failed', failure_code: 'PROVIDER_REJECTED' });
    expect(await itemsAbout(a.id)).toHaveLength(1);
  });

  describe('delivery webhook (§4.11)', () => {
    it('records a signed event once, without the address or the subject, and refuses every other', async () => {
      const personId = await person('hook@example.test');
      const n = await notice(personId);
      await deliverQueued(t.app);
      const a = await attempt(n.id, 'email');
      expect((await webhook('email.delivered', a, {}, { key: Buffer.from('other') })).status).toBe(
        401,
      );
      expect((await t.http.post('/v1/webhooks/messaging/resend').send({})).status).toBe(401);
      expect(await attempt(n.id, 'email')).toMatchObject({ status: 'provider_accepted' });

      const first = await webhook('email.delivered', a, {}, { id: 'msg_same' });
      expect(first.status, JSON.stringify(first.body)).toBe(202);
      expect(first.body).toMatchObject({ duplicate: false });
      const again = await webhook('email.delivered', a, {}, { id: 'msg_same' });
      expect(again.body).toEqual({ ...first.body, duplicate: true });
      expect(await attempt(n.id, 'email')).toMatchObject({ status: 'delivered' });
      const stored = await t.db
        .selectFrom('inbox_events')
        .select(['payload', 'provider'])
        .where('id', '=', first.body.inboxEventId)
        .executeTakeFirstOrThrow();
      expect(stored.provider).toBe('resend');
      expect(JSON.stringify(stored.payload)).not.toMatch(/example\.test|Practice moved/);
    });

    it('answers for the selected adapter only: the fake and a service without webhooks are not found', async () => {
      for (const name of ['fake-messaging', 'expo', 'other']) {
        expect((await t.http.post(`/v1/webhooks/messaging/${name}`).send({})).status).toBe(404);
      }
    });

    it('acknowledges a signed event that is not about a message of ours, and records nothing', async () => {
      const elsewhere = await webhook(
        'email.delivered',
        { id: newId(), provider_message_id: 'mail-elsewhere' },
        {},
        { organizationId: newId() },
      );
      expect(elsewhere.status).toBe(202);
      expect(elsewhere.body).toEqual({ inboxEventId: null, duplicate: false });
    });
  });

  it('SPK-COMMS-004: a bounce fails the attempt and stops later email to that address until it is confirmed again', async () => {
    const personId = await person('gone@example.test');
    const first = await notice(personId);
    await deliverQueued(t.app);
    const a = await attempt(first.id, 'email');
    await webhook('email.bounced', a, { bounce: { type: 'Permanent', message: 'No such user' } });
    expect(await attempt(first.id, 'email')).toMatchObject({ status: 'failed' });
    expect(await itemsAbout(a.id)).toHaveLength(1);
    // Kept as a hash, never as the address (§4.14).
    const stored = await t.db
      .selectFrom('undeliverable_addresses')
      .selectAll()
      .where('delivery_attempt_id', '=', a.id)
      .execute();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      reason: 'bounced',
      address_hash: addressHash('gone@example.test'),
    });

    email.reset();
    const second = await notice(personId);
    await deliverQueued(t.app);
    expect(email.requests).toHaveLength(0);
    const refused = await attempt(second.id, 'email');
    expect(refused).toMatchObject({ status: 'failed', failure_code: 'NO_ADDRESS' });
    expect(refused.error).toMatch(/came back/);

    // The person confirmed the address after that: it is used again.
    t.clock.advance(60_000);
    await t.db
      .updateTable('contact_points')
      .set({ verified_at: t.clock.now() })
      .where('person_id', '=', personId)
      .execute();
    await notice(personId);
    await deliverQueued(t.app);
    expect(email.requests).toHaveLength(1);
  });

  it('SPK-COMMS-004: a full mailbox fails one email and leaves the address usable', async () => {
    const personId = await person('full@example.test');
    const first = await notice(personId);
    await deliverQueued(t.app);
    await webhook('email.bounced', await attempt(first.id, 'email'), {
      bounce: { type: 'Transient', subType: 'MailboxFull' },
    });
    expect(await attempt(first.id, 'email')).toMatchObject({ status: 'failed' });
    email.reset();
    await notice(personId);
    await deliverQueued(t.app);
    expect(email.requests).toHaveLength(1);
  });

  it('SPK-COMMS-004, SPK-COMMS-007: a spam report stops all email to that address for good, although the email arrived', async () => {
    const personId = await person('spam@example.test');
    const first = await notice(personId);
    await deliverQueued(t.app);
    const a = await attempt(first.id, 'email');
    await webhook('email.delivered', a);
    await webhook('email.complained', a);
    expect(await attempt(first.id, 'email')).toMatchObject({ status: 'delivered' });
    // A later bounce does not soften it, and confirming the address again does not lift it.
    await webhook('email.bounced', a, { bounce: { type: 'Permanent' } });
    t.clock.advance(60_000);
    await t.db
      .updateTable('contact_points')
      .set({ verified_at: t.clock.now() })
      .where('person_id', '=', personId)
      .execute();
    email.reset();
    const second = await notice(personId);
    await deliverQueued(t.app);
    expect(email.requests).toHaveLength(0);
    expect((await attempt(second.id, 'email')).error).toMatch(/spam/);
  });

  describe('confirmed addresses (SPK-COMMS-003, §4.14)', () => {
    it('a notice about a child, and a protected notice, never go to an address nobody confirmed', async () => {
      const guardian = await person('typed@example.test', { verified: false });
      const child = await createPersonFixture(t, { kind: 'child' });
      await createRelationshipFixture(t, {
        actorPersonId: guardian,
        subjectPersonId: child,
        permissions: [...ALL_PERMISSIONS],
      });
      const aboutChild = await notice(child, { title: 'Injury report', protected: true });
      const plainAboutChild = await notice(child);
      const aboutSelf = await notice(guardian, { protected: true });
      await deliverQueued(t.app);
      expect(email.requests).toHaveLength(0);
      for (const n of [aboutChild, plainAboutChild, aboutSelf]) {
        const a = await attempt(n.id, 'email');
        expect(a).toMatchObject({
          status: 'failed',
          failure_code: 'NO_ADDRESS',
          error: 'address not confirmed',
        });
        // The front desk hears of it and can ask the family to confirm.
        expect(await itemsAbout(a.id)).toHaveLength(1);
      }
      // An ordinary notice about the adult themself still uses what is on record.
      await notice(guardian);
      await deliverQueued(t.app);
      expect(email.requests).toHaveLength(1);

      await t.db
        .updateTable('contact_points')
        .set({ verified_at: t.clock.now() })
        .where('person_id', '=', guardian)
        .execute();
      await notice(child, { title: 'Injury report', protected: true });
      await deliverQueued(t.app);
      expect(email.requests).toHaveLength(2);
      expect(email.requests[1]).toMatchObject({ body: { to: ['typed@example.test'] } });
    });
  });

  describe('push devices (SPK-UX-001)', () => {
    async function withPhone() {
      const personId = await createPersonFixture(t, { kind: 'adult' });
      await createAccountFixture(t, { personId });
      const device = await registerPushDeviceFixture(t, {
        personId,
        token: `ExponentPushToken[${newId()}]`,
      });
      return { personId, ...device };
    }
    const device = (id: string) =>
      t.db.selectFrom('push_devices').selectAll().where('id', '=', id).executeTakeFirstOrThrow();

    it('SPK-UX-001: a device the service says is gone is retired with the send, and nothing more goes to it', async () => {
      const phone = await withPhone();
      push.next({
        status: 200,
        body: { data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] },
      });
      const n = await notice(phone.personId);
      await deliverQueued(t.app);
      expect(await attempt(n.id, 'push')).toMatchObject({
        status: 'failed',
        failure_code: 'NO_ADDRESS',
      });
      expect(await device(phone.deviceId)).toMatchObject({
        status: 'revoked',
        revoked_reason: 'not_registered',
        token: null,
      });
      push.reset();
      await notice(phone.personId);
      await deliverQueued(t.app);
      expect(push.requests).toHaveLength(0);
    });

    it('SPK-COMMS-004: the later receipts retire a dead device and fail a notice no device took', async () => {
      const phone = await withPhone();
      const fine = await withPhone();
      const lost = await notice(phone.personId);
      const kept = await notice(fine.personId);
      await deliverQueued(t.app);
      const a = await attempt(lost.id, 'push');
      const b = await attempt(kept.id, 'push');
      expect(a).toMatchObject({ status: 'provider_accepted', provider: 'expo' });
      // Too early: the service has no answer yet, so it is not asked.
      push.reset();
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
      expect(push.requests).toHaveLength(0);

      t.clock.advance(15 * 60_000);
      push.next({
        status: 200,
        body: {
          data: {
            [a.provider_message_id!]: {
              status: 'error',
              message: 'gone',
              details: { error: 'DeviceNotRegistered' },
            },
            [b.provider_message_id!]: { status: 'ok' },
          },
        },
      });
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
      expect(await attempt(lost.id, 'push')).toMatchObject({
        status: 'failed',
        failure_code: 'NO_ADDRESS',
      });
      expect(await device(phone.deviceId)).toMatchObject({ status: 'revoked', token: null });
      // Taken by the phone's maker is still not proof that it was shown.
      expect(await attempt(kept.id, 'push')).toMatchObject({ status: 'provider_accepted' });
      expect(await device(fine.deviceId)).toMatchObject({ status: 'active' });
      push.reset();
      t.clock.advance(3_600_000);
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
      expect(push.requests).toHaveLength(0);
    });

    it('SPK-COMMS-004: a receipt that never comes is asked for again and given up after a day', async () => {
      const phone = await withPhone();
      const n = await notice(phone.personId);
      await deliverQueued(t.app);
      const a = await attempt(n.id, 'push');
      const receipt = () =>
        t.db
          .selectFrom('push_receipts')
          .selectAll()
          .where('delivery_attempt_id', '=', a.id)
          .executeTakeFirstOrThrow();
      t.clock.advance(15 * 60_000);
      push.next({ status: 503 });
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
      expect(await receipt()).toMatchObject({ status: 'pending', revision: 1 });
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
      expect(await receipt()).toMatchObject({ status: 'pending', revision: 2 });
      t.clock.advance(24 * 3_600_000);
      await t.runPeriodicJobs([CHECK_PUSH_RECEIPTS_JOB]);
      expect(await receipt()).toMatchObject({ status: 'expired' });
      expect(await attempt(n.id, 'push')).toMatchObject({ status: 'provider_accepted' });
      expect(await device(phone.deviceId)).toMatchObject({ status: 'active' });
    });

    it('§4.4: the database keeps each receipt once, with a time and a reason when it is settled', async () => {
      const row = await t.db.selectFrom('push_receipts').selectAll().executeTakeFirstOrThrow();
      const insert = (overrides: Partial<Record<keyof typeof row, unknown>>) =>
        t.db
          .insertInto('push_receipts')
          .values({
            ...row,
            id: newId(),
            receipt_id: `r-${newId()}`,
            ...overrides,
          } as never)
          .execute();
      await expect(insert({ receipt_id: row.receipt_id })).rejects.toThrow(/unique|duplicate/i);
      await expect(insert({})).rejects.toThrow(/unique|duplicate/i);
      for (const change of [
        sql`status = 'pending', settled_at = now(), problem = null`,
        sql`status = 'accepted', settled_at = null`,
        sql`status = 'rejected', settled_at = now(), problem = null`,
        sql`check_after = sent_at - interval '1 second'`,
      ]) {
        await expect(
          sql`update push_receipts set ${change} where id = ${row.id}`.execute(t.db),
        ).rejects.toThrow(/check/i);
      }
    });
  });

  it('§4.4: the database keeps an undeliverable address as a hash, once per channel', async () => {
    const row = await t.db
      .selectFrom('undeliverable_addresses')
      .selectAll()
      .executeTakeFirstOrThrow();
    await expect(
      t.db
        .insertInto('undeliverable_addresses')
        .values({ ...row, id: newId() })
        .execute(),
    ).rejects.toThrow(/unique|duplicate/i);
    await expect(
      sql`update undeliverable_addresses set address_hash = 'someone@example.test' where id = ${row.id}`.execute(
        t.db,
      ),
    ).rejects.toThrow(/check/i);
    await expect(
      sql`update delivery_attempts set address_hash = 'someone@example.test' where id = ${row.delivery_attempt_id}`.execute(
        t.db,
      ),
    ).rejects.toThrow(/check/i);
  });
});
