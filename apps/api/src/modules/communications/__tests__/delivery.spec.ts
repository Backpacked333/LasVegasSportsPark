import { newId, systemPrincipal, type Principal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { APP_CONFIG, Inbox, UnitOfWork, type AppConfig } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createOrganizationPeople,
  createPersonFixture,
  createRelationshipFixture,
  type OrganizationPeople,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { COMMUNICATIONS_POLICY, type CommunicationsPolicy } from '../communications.policy';
import { MessagingWebhooksController } from '../controllers/webhooks.controller';
import { CHANNEL_PROVIDERS, type ChannelProviderPort, type ChannelSendRequest } from '../ports';
import {
  FAKE_MESSAGING_SIGNATURE_HEADER,
  FakeMessagingProvider,
} from '../providers/fake-messaging.provider';
import { DeliveryWorker } from '../services/delivery-worker';
import {
  attemptsOf,
  composeAndDispatch,
  deliverQueued,
  fakeProviders,
  recordReceipt,
  registerPushDeviceFixture,
  type FakeProviders,
} from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

const key = () => `k-${newId()}`;

describe('delivery states (SPK-COMMS-004, §4.5 actual delivery states, §4.11 provider calls and receipts)', () => {
  let t: TestApp;
  let org: string;
  let people: OrganizationPeople;
  let system: Principal;
  let fakes: FakeProviders;
  let parent: { Authorization: string };
  let pushToken: string;

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
    });
    org = t.organizationId;
    system = systemPrincipal(org, 'test');
    fakes = fakeProviders(t.app);
    people = await createOrganizationPeople(t);
    await createContactPointFixture(t, {
      personId: people.adult.personId,
      kind: 'email',
      value: 'parent@example.test',
      verified: true,
    });
    parent = await authHeaderForPerson(t, people.adult.personId);
    // COM-01: the push channel reaches the person's registered devices.
    pushToken = (await registerPushDeviceFixture(t, { personId: people.adult.personId })).token;
  });
  beforeEach(() => {
    fakes.push.reset();
    fakes.email.reset();
    fakes.sms.reset();
  });
  afterAll(async () => {
    await t.close();
  });

  const notice = (overrides: object = {}) => ({
    kind: 'placement' as const,
    audience: { subjectPersonIds: [people.child.personId] },
    title: 'Placement confirmed',
    body: 'Your child has been placed on the Lions.',
    ...overrides,
  });

  const attemptsByChannel = async (notificationId: string) => {
    const rows = await attemptsOf(t.db, org, notificationId);
    return Object.fromEntries(rows.map((r) => [r.channel, r]));
  };

  it('SPK-COMMS-004: queued → provider accepted → delivered only on a receipt; a push is never marked delivered without one; duplicate receipts change nothing', async () => {
    const n = await composeAndDispatch(t.app, system, notice());
    expect(n.status).toBe('dispatched');
    let a = await attemptsByChannel(n.id);
    expect(a['in_app']).toMatchObject({ status: 'delivered', provider: 'in_app' });
    expect(a['push']).toMatchObject({ status: 'queued', provider: 'fake-messaging' });
    expect(a['email']).toMatchObject({ status: 'queued' });
    expect(a['sms']).toBeUndefined(); // off by default (DEC-062)

    const summary = await deliverQueued(t.app);
    expect(summary).toMatchObject({ claimed: 2, accepted: 2 });
    expect(fakes.email.sent).toHaveLength(1);
    expect(fakes.email.sent[0]).toMatchObject({ address: 'parent@example.test', channel: 'email' });
    expect(fakes.push.sent[0]).toMatchObject({ address: pushToken, addresses: [pushToken] });
    a = await attemptsByChannel(n.id);
    expect(a['push']).toMatchObject({
      status: 'provider_accepted',
      provider_message_id: `push-${a['push']?.id}`,
    });
    expect(a['push']?.accepted_at).not.toBeNull();
    expect(a['push']?.delivered_at).toBeNull();
    expect(a['email']?.status).toBe('provider_accepted');
    // nothing is re-sent on the next pass
    expect((await deliverQueued(t.app)).claimed).toBe(0);

    const emailAttempt = a['email'] as { id: string };
    const r1 = await recordReceipt(
      t.app,
      fakes.email,
      { attemptId: emailAttempt.id, organizationId: org },
      'delivered',
      { eventId: 'evt-email-delivered' },
    );
    expect(r1.duplicate).toBe(false);
    a = await attemptsByChannel(n.id);
    expect(a['email']).toMatchObject({ status: 'delivered' });
    expect(a['email']?.delivered_at).not.toBeNull();
    const revision = a['email']?.revision;
    // same provider event id: recorded once, processed once
    const r2 = await recordReceipt(
      t.app,
      fakes.email,
      { attemptId: emailAttempt.id, organizationId: org },
      'delivered',
      { eventId: 'evt-email-delivered' },
    );
    expect(r2.duplicate).toBe(true);
    // a fresh receipt that repeats an older fact is ignored rather than rewriting the state
    await recordReceipt(
      t.app,
      fakes.email,
      { attemptId: emailAttempt.id, organizationId: org },
      'accepted',
    );
    a = await attemptsByChannel(n.id);
    expect(a['email']).toMatchObject({ status: 'delivered', revision });
    // the push is still only accepted: no receipt, no delivery claim
    expect(a['push']?.status).toBe('provider_accepted');
    const deliveredEvents = await t.db
      .selectFrom('outbox_events')
      .select('aggregate_id')
      .where('event_type', '=', 'communications.delivery_delivered')
      .where('aggregate_id', '=', emailAttempt.id)
      .execute();
    expect(deliveredEvents).toHaveLength(1);
  });

  it('a provider rejection is recorded as failed and raises a front-desk exception for an essential notice (SPK-UX-006)', async () => {
    fakes.email.scriptNext('failed');
    const n = await composeAndDispatch(t.app, system, notice());
    await deliverQueued(t.app);
    const a = await attemptsByChannel(n.id);
    expect(a['email']).toMatchObject({ status: 'failed', failure_code: 'PROVIDER_REJECTED' });
    expect(a['email']?.failed_at).not.toBeNull();
    expect(a['push']?.status).toBe('provider_accepted');
    const exception = await t.db
      .selectFrom('operational_exceptions')
      .selectAll()
      .where('category', '=', 'communications.delivery_failed')
      .where('affected_id', '=', a['email']?.id as string)
      .executeTakeFirst();
    expect(exception).toMatchObject({ owner_queue: 'front_desk', status: 'open' });
    // a later receipt cannot resurrect a failed attempt
    await recordReceipt(
      t.app,
      fakes.email,
      { attemptId: a['email']?.id as string, organizationId: org },
      'delivered',
    );
    expect((await attemptsByChannel(n.id))['email']?.status).toBe('failed');
  });

  it('an unknown outcome stays unknown (no retry, no guess) until a receipt from the inbox resolves it', async () => {
    fakes.push.scriptNext('unknown');
    fakes.email.scriptNext('throw');
    const n = await composeAndDispatch(t.app, system, notice());
    const first = await deliverQueued(t.app);
    expect(first).toMatchObject({ claimed: 2, unknown: 2 });
    let a = await attemptsByChannel(n.id);
    expect(a['push']?.status).toBe('unknown');
    expect(a['email']?.status).toBe('unknown');
    expect(a['email']?.error).toMatch(/adapter failed/);
    expect((await deliverQueued(t.app)).claimed).toBe(0);
    expect(fakes.push.sent).toHaveLength(1);

    await recordReceipt(
      t.app,
      fakes.push,
      { attemptId: a['push']?.id as string, organizationId: org },
      'delivered',
    );
    await recordReceipt(
      t.app,
      fakes.email,
      { attemptId: a['email']?.id as string, organizationId: org },
      'accepted',
    );
    a = await attemptsByChannel(n.id);
    expect(a['push']?.status).toBe('delivered');
    expect(a['email']?.status).toBe('provider_accepted');
    await recordReceipt(
      t.app,
      fakes.email,
      { attemptId: a['email']?.id as string, organizationId: org },
      'failed',
      { error: 'mailbox full' },
    );
    a = await attemptsByChannel(n.id);
    expect(a['email']).toMatchObject({
      status: 'failed',
      failure_code: 'PROVIDER_REJECTED',
      error: 'mailbox full',
    });
  });

  it('§4.12: a hand-off interrupted before its outcome was recorded is marked unknown, never sent again blindly', async () => {
    const n = await composeAndDispatch(t.app, system, notice());
    const a = await attemptsByChannel(n.id);
    // simulate a worker that died after marking the call but before recording the result
    await t.db
      .updateTable('delivery_attempts')
      .set({ attempted_at: t.clock.now() })
      .where('id', '=', a['email']?.id as string)
      .execute();
    const summary = await deliverQueued(t.app);
    expect(summary).toMatchObject({ claimed: 2, accepted: 1, unknown: 1 });
    expect(fakes.email.sent).toHaveLength(0);
    expect(fakes.push.sent).toHaveLength(1);
    expect((await attemptsByChannel(n.id))['email']).toMatchObject({ status: 'unknown' });
  });

  /** Runs `fn` with every external fake's `send` wrapped by `around`, restoring them afterwards. */
  async function withSendHook<T>(
    around: (request: ChannelSendRequest) => Promise<void>,
    fn: () => Promise<T>,
  ): Promise<T> {
    const providers = [fakes.push, fakes.email];
    const originals = providers.map((p) => p.send.bind(p));
    providers.forEach((p, i) => {
      p.send = async (request) => {
        await around(request);
        return (originals[i] as FakeMessagingProvider['send'])(request);
      };
    });
    try {
      return await fn();
    } finally {
      providers.forEach((p, i) => {
        p.send = originals[i] as FakeMessagingProvider['send'];
      });
    }
  }

  const sendsPerAttempt = () => {
    const counts = new Map<string, number>();
    for (const r of [...fakes.push.sent, ...fakes.email.sent]) {
      counts.set(r.attemptId, (counts.get(r.attemptId) ?? 0) + 1);
    }
    return counts;
  };

  it('§4.12 / SPK-COMMS-004: a second poller that takes over expired leases mid-batch never makes the provider receive one attempt twice', async () => {
    await deliverQueued(t.app); // nothing left over from earlier cases
    fakes.push.reset();
    fakes.email.reset();
    const worker = t.app.get(DeliveryWorker);
    const lease = t.app.get<CommunicationsPolicy>(COMMUNICATIONS_POLICY).deliveryLeaseSeconds;
    const notices = [];
    for (let i = 0; i < 4; i += 1) {
      notices.push(await composeAndDispatch(t.app, system, notice({ title: `Lease ${i}` })));
    }
    const ids = new Set<string>();
    for (const n of notices) {
      for (const a of await attemptsOf(t.db, org, n.id)) if (a.channel !== 'in_app') ids.add(a.id);
    }
    expect(ids.size).toBe(8);

    // A slow but successful provider: every call takes 20 s. Once the first worker's batch lease has
    // run out, a second poller runs and claims the tail of that batch.
    const started = t.clock.now().getTime();
    let secondPoller: Promise<unknown> | null = null;
    const first = await withSendHook(
      async () => {
        t.clock.advance(20_000);
        if (!secondPoller && t.clock.now().getTime() - started > lease * 1000) {
          secondPoller = worker.runOnce();
          await secondPoller;
        }
      },
      () => worker.runOnce(),
    );
    expect(secondPoller).not.toBeNull();
    const counts = sendsPerAttempt();
    expect([...counts.keys()].sort()).toEqual([...ids].sort());
    expect([...counts.values()].every((c) => c === 1)).toBe(true);
    expect(first.accepted + first.skipped).toBe(8);
    expect(first.skipped).toBeGreaterThan(0);
    for (const n of notices) {
      const external = (await attemptsOf(t.db, org, n.id)).filter((a) => a.channel !== 'in_app');
      expect(external.map((a) => a.status)).toEqual(['provider_accepted', 'provider_accepted']);
    }
  });

  it('§4.11 / §4.12: an attempt another poller re-claimed after this worker’s lease expired is left to that poller, then handed over exactly once', async () => {
    await deliverQueued(t.app);
    fakes.push.reset();
    fakes.email.reset();
    const worker = t.app.get(DeliveryWorker);
    const lease = t.app.get<CommunicationsPolicy>(COMMUNICATIONS_POLICY).deliveryLeaseSeconds;
    const n = await composeAndDispatch(t.app, system, notice({ title: 'Fenced lease' }));
    let reclaimed = false;
    const summary = await withSendHook(
      async () => {
        if (reclaimed) return;
        reclaimed = true;
        // The first call outlasts the batch lease; another poller claims the other attempt.
        t.clock.advance((lease + 1) * 1000);
        await t.db
          .updateTable('delivery_attempts')
          .set({ locked_until: new Date(t.clock.now().getTime() + lease * 1000) })
          .where('notification_id', '=', n.id)
          .where('channel', '<>', 'in_app')
          .where('status', '=', 'queued')
          .where('attempted_at', 'is', null)
          .execute();
      },
      () => worker.runOnce(),
    );
    expect(summary).toMatchObject({ claimed: 2, accepted: 1, skipped: 1 });
    let external = (await attemptsOf(t.db, org, n.id)).filter((a) => a.channel !== 'in_app');
    const held = external.find((a) => a.status === 'queued');
    expect(held).toMatchObject({ attempted_at: null }); // not handed over by the expired worker
    expect(sendsPerAttempt().get(held?.id as string)).toBeUndefined();

    t.clock.advance((lease + 1) * 1000); // the other poller died; its lease runs out too
    expect(await deliverQueued(t.app)).toMatchObject({ claimed: 1, accepted: 1 });
    external = (await attemptsOf(t.db, org, n.id)).filter((a) => a.channel !== 'in_app');
    expect(external.map((a) => a.status)).toEqual(['provider_accepted', 'provider_accepted']);
    expect([...sendsPerAttempt().values()]).toEqual([1, 1]);
  });

  it('SPK-UX-006: a person who gave no address for the channel gets a failed attempt (NO_ADDRESS) and no item for the desk; one that cannot be used is an item', async () => {
    const guardian = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: guardian });
    await registerPushDeviceFixture(t, { personId: guardian });
    const child = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, {
      actorPersonId: guardian,
      subjectPersonId: child,
      permissions: ['view', 'receive_messages'],
    });
    const n = await composeAndDispatch(
      t.app,
      system,
      notice({ audience: { subjectPersonIds: [child] } }),
    );
    await deliverQueued(t.app);
    const a = await attemptsByChannel(n.id);
    expect(a['email']).toMatchObject({ status: 'failed', failure_code: 'NO_ADDRESS' });
    expect(a['push']?.status).toBe('provider_accepted');
    expect(fakes.email.sent).toHaveLength(0);
    const items = (attemptId: string | undefined) =>
      t.db
        .selectFrom('operational_exceptions')
        .select(['category', 'owner_queue', 'status'])
        .where('affected_id', '=', attemptId as string)
        .execute();
    expect(await items(a['email']?.id)).toEqual([]);

    // An address nobody confirmed is on record now: a child's notice may not use it, so it is raised.
    await createContactPointFixture(t, {
      personId: guardian,
      kind: 'email',
      value: 'unconfirmed@example.test',
      verified: false,
    });
    const second = await composeAndDispatch(
      t.app,
      system,
      notice({ audience: { subjectPersonIds: [child] } }),
    );
    await deliverQueued(t.app);
    const b = await attemptsByChannel(second.id);
    expect(b['email']).toMatchObject({ status: 'failed', failure_code: 'NO_ADDRESS' });
    expect(await items(b['email']?.id)).toEqual([
      { category: 'communications.delivery_failed', owner_queue: 'front_desk', status: 'open' },
    ]);
  });

  it('§4.11 webhook: a signed receipt is accepted once (202), an unsigned one is refused (401), a duplicate is flagged', async () => {
    const n = await composeAndDispatch(t.app, system, notice());
    await deliverQueued(t.app);
    const a = await attemptsByChannel(n.id);
    const { body, signature } = fakes.email.receipt(
      { attemptId: a['email']?.id as string, organizationId: org },
      'delivered',
    );
    const unsigned = await t.http.post('/v1/webhooks/messaging/fake-messaging').send(body);
    expect(unsigned.status).toBe(401);
    const tampered = await t.http
      .post('/v1/webhooks/messaging/fake-messaging')
      .set(FAKE_MESSAGING_SIGNATURE_HEADER, FakeMessagingProvider.sign({ ...body, id: 'x' }))
      .send(body);
    expect(tampered.status).toBe(401);
    const accepted = await t.http
      .post('/v1/webhooks/messaging/fake-messaging')
      .set(FAKE_MESSAGING_SIGNATURE_HEADER, signature)
      .send(body);
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({ duplicate: false });
    const duplicate = await t.http
      .post('/v1/webhooks/messaging/fake-messaging')
      .set(FAKE_MESSAGING_SIGNATURE_HEADER, signature)
      .send(body);
    expect(duplicate.status).toBe(202);
    expect(duplicate.body).toMatchObject({
      duplicate: true,
      inboxEventId: accepted.body.inboxEventId,
    });
    expect((await attemptsByChannel(n.id))['email']?.status).toBe('provider_accepted'); // not yet processed
    await t.app.get(Inbox).runOnce();
    expect((await attemptsByChannel(n.id))['email']?.status).toBe('delivered');
    expect((await t.http.post('/v1/webhooks/messaging/other').send(body)).status).toBe(404);
  });

  it('§4.11 / §5.2: the fake provider’s receipts, signed with a published test secret, are refused in production; a receipt resolves only attempts of the provider that sent it', async () => {
    const n = await composeAndDispatch(t.app, system, notice());
    await deliverQueued(t.app);
    const a = await attemptsByChannel(n.id);
    const { body, signature } = fakes.email.receipt(
      { attemptId: a['email']?.id as string, organizationId: org },
      'delivered',
    );
    const production = new MessagingWebhooksController(
      t.app.get(Inbox),
      t.app.get(UnitOfWork),
      { ...t.app.get<AppConfig>(APP_CONFIG), NODE_ENV: 'production' },
      t.clock,
      t.app.get<ChannelProviderPort[]>(CHANNEL_PROVIDERS),
    );
    await expect(
      production.receive(
        'fake-messaging',
        { headers: { [FAKE_MESSAGING_SIGNATURE_HEADER]: signature } } as never,
        Buffer.from(JSON.stringify(body)),
      ),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const recorded = await t.db
      .selectFrom('inbox_events')
      .select('id')
      .where('provider_event_id', '=', body.id)
      .execute();
    expect(recorded).toEqual([]);
    // a receipt from another provider (or for the platform-delivered in-app attempt) is unmatched
    const worker = t.app.get(DeliveryWorker);
    const outcome = await t.app.get(UnitOfWork).run(({ trx }) =>
      worker.applyReceipt(
        trx,
        {
          attemptId: a['email']?.id as string,
          organizationId: org,
          providerMessageId: a['email']?.provider_message_id as string,
          status: 'delivered',
          error: null,
        },
        newId(),
        'another-provider',
      ),
    );
    expect(outcome).toBe('unmatched');
    expect((await attemptsByChannel(n.id))['email']?.status).toBe('provider_accepted');
  });

  it('SPK-UX-003 inbox: in-app notices newest first; read and acknowledge are real states; a repeat from an older revision answers the current item (§4.9); another person’s notice is not found', async () => {
    const first = await composeAndDispatch(t.app, system, notice({ title: 'First notice' }));
    t.clock.advance(60_000);
    const second = await composeAndDispatch(t.app, system, notice({ title: 'Second notice' }));
    const inbox = await t.http.get('/v1/me/inbox?limit=2').set(parent);
    expect(inbox.status).toBe(200);
    expect(inbox.body.items[0]).toMatchObject({ notificationId: second.id, status: 'delivered' });
    expect(inbox.body.items[1]).toMatchObject({ notificationId: first.id, status: 'delivered' });
    expect(inbox.body.nextCursor).toEqual(expect.any(String));
    const attemptId = inbox.body.items[0].attemptId as string;

    const read = await t.http
      .post(`/v1/me/inbox/${attemptId}/read`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({});
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ status: 'read' });
    expect(read.body.readAt).toEqual(expect.any(String));
    const unread = await t.http.get('/v1/me/inbox?unreadOnly=true&limit=50').set(parent);
    expect(unread.body.items.map((i: { attemptId: string }) => i.attemptId)).not.toContain(
      attemptId,
    );

    const ack = await t.http
      .post(`/v1/me/inbox/${attemptId}/acknowledge`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ note: 'Seen, thanks' });
    expect(ack.status).toBe(200);
    expect(ack.body).toMatchObject({ status: 'acknowledged' });
    const ackAgain = await t.http
      .post(`/v1/me/inbox/${attemptId}/acknowledge`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({});
    expect(ackAgain.status).toBe(200); // recorded once per recipient
    const acks = await t.db
      .selectFrom('notification_acknowledgments')
      .selectAll()
      .where('delivery_attempt_id', '=', attemptId)
      .execute();
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({ via: 'in_app', note: 'Seen, thanks' });
    const readAfterAck = await t.http
      .post(`/v1/me/inbox/${attemptId}/read`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({});
    expect(readAfterAck.body.status).toBe('acknowledged');

    // acknowledging directly from delivered also records the read instant
    const otherAttempt = inbox.body.items[1].attemptId as string;
    const direct = await t.http
      .post(`/v1/me/inbox/${otherAttempt}/acknowledge`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ expectedRevision: 1 });
    expect(direct.body).toMatchObject({ status: 'acknowledged' });
    expect(direct.body.readAt).toEqual(expect.any(String));

    // somebody else's notice does not exist for this principal (§4.10)
    const stranger = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: stranger });
    const strangerAuth = await authHeaderForPerson(t, stranger);
    const denied = await t.http
      .post(`/v1/me/inbox/${attemptId}/read`)
      .set(strangerAuth)
      .set('Idempotency-Key', key())
      .send({});
    expect(denied.status).toBe(404);
    expect((await t.http.get('/v1/me/inbox').set(strangerAuth)).body.items).toEqual([]);
    // §4.9: reading or acknowledging again from a device that saw an older revision overwrites
    // nothing, so it answers the current item instead of STALE_REVISION.
    const readAgain = await t.http
      .post(`/v1/me/inbox/${otherAttempt}/read`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ expectedRevision: 1 });
    expect(readAgain.status).toBe(200);
    expect(readAgain.body).toMatchObject({ status: 'acknowledged', revision: 2 });
    const ackAgainStale = await t.http
      .post(`/v1/me/inbox/${otherAttempt}/acknowledge`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ expectedRevision: 1 });
    expect(ackAgainStale.status).toBe(200);
    expect(ackAgainStale.body).toMatchObject({ status: 'acknowledged', revision: 2 });
    expect(
      await t.db
        .selectFrom('notification_acknowledgments')
        .select('id')
        .where('delivery_attempt_id', '=', otherAttempt)
        .execute(),
    ).toHaveLength(1);
  });
});
