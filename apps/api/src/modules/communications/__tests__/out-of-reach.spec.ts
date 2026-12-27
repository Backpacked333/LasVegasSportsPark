import { newId, systemPrincipal, type NotSeenList, type Principal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OperationalExceptions, Outbox, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createPersonFixture,
  createRelationshipFixture,
  createStaffMemberFixture,
  IdentityEvents,
  PeopleService,
} from '../../identity';
import { SupportModule } from '../../support';
import { CommunicationsModule } from '../communications.module';
import { NOT_REACHABLE_EXCEPTION, WaitingNotices } from '../services/waiting-notices';
import { NotificationsService, type ComposeInput } from '../services/notifications.service';
import {
  attemptsOf,
  composeAndDispatch,
  deliverQueued,
  dispatchOutbox,
  fakeProviders,
  type FakeProviders,
} from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

/**
 * SPK-COMMS-004 "messages must represent actual delivery states", SPK-UX-006: nobody is counted or
 * recorded as reached who has no way to receive a notice, and staff see whom to call.
 */
describe('people a notice cannot reach (SPK-COMMS-004, SPK-UX-006)', () => {
  let t: TestApp;
  let org: string;
  let system: Principal;
  let desk: { Authorization: string };
  let fakes: FakeProviders;

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, SupportModule],
      principalResolver: 'module',
      clockStart: '2026-11-02T18:00:00Z',
      // As a pilot starts: nothing but the app.
      env: {
        MESSAGING_EMAIL_PROVIDER: 'none',
        MESSAGING_PUSH_PROVIDER: 'none',
        MESSAGING_SMS_PROVIDER: 'none',
      },
    });
    org = t.organizationId;
    system = systemPrincipal(org, 'test');
    fakes = fakeProviders(t.app);
    const staff = await createStaffMemberFixture(t, { roles: ['front_desk'] });
    desk = await authHeaderForPerson(t, staff.personId);
  });
  beforeEach(() => fakes.email.reset());
  afterAll(async () => {
    await t.close();
  });

  /** A child with one guardian who may receive messages. */
  async function family(options: { account: boolean; phone?: string }, ctx: TestApp = t) {
    const guardian = await createPersonFixture(ctx, { kind: 'adult' });
    const child = await createPersonFixture(ctx, { kind: 'child' });
    await createRelationshipFixture(ctx, { actorPersonId: guardian, subjectPersonId: child });
    if (options.account) await createAccountFixture(ctx, { personId: guardian });
    if (options.phone) {
      await createContactPointFixture(ctx, {
        personId: guardian,
        kind: 'phone',
        value: options.phone,
      });
    }
    return { guardian, child };
  }
  const canceled = (subjects: string[], over: Partial<ComposeInput> = {}): ComposeInput => ({
    kind: 'cancellation',
    audience: { subjectPersonIds: subjects },
    protected: true,
    title: 'Canceled: U10 practice',
    body: 'U10 practice on Tue, Nov 3 is canceled.',
    ...over,
  });
  const linkAccount = async (personId: string) => {
    const account = await createAccountFixture(t, { personId });
    await t.app.get(UnitOfWork).run(({ trx }) =>
      t.app.get(Outbox).enqueue(trx, IdentityEvents.accountLinked, {
        organizationId: org,
        aggregateType: 'account',
        aggregateId: account.id,
        payload: { accountId: account.id, personId, via: 'claim' },
      }),
    );
  };
  const itemsOf = async (notificationId: string) =>
    (
      await t.app.get(OperationalExceptions).list(org, {
        category: NOT_REACHABLE_EXCEPTION,
        affectedType: 'notification',
        affectedId: notificationId,
      })
    ).items;
  const notSeen = async (id: string, as = desk): Promise<NotSeenList> => {
    const res = await t.http.get(`/v1/notifications/${id}/not-seen`).set(as);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body as NotSeenList;
  };

  it('SPK-COMMS-004: a person without an account is not reached in the app, and the count says so', async () => {
    const signedUp = await family({ account: true });
    const notSignedUp = await family({ account: false });
    const res = await t.http
      .post('/v1/notification-audience-counts')
      .set(desk)
      .send({
        kind: 'cancellation',
        audience: { subjectPersonIds: [signedUp.child, notSignedUp.child] },
      });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ count: 2, unreachable: 1, noAccount: 1 });
    const channels = Object.fromEntries(
      (res.body.channels as Array<{ channel: string }>).map((c) => [c.channel, c]),
    );
    expect(channels.in_app).toMatchObject({ available: true, reachable: 1, noAddress: 1 });
    for (const outside of ['email', 'push', 'sms']) {
      expect(channels[outside]).toMatchObject({ available: false, reachable: 0 });
    }
  });

  it('SPK-COMMS-004: email counts only people it has an address for, and only a confirmed one for a notice about a child', async () => {
    const withEmail = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-11-02T18:00:00Z',
      env: { MESSAGING_PUSH_PROVIDER: 'none', MESSAGING_SMS_PROVIDER: 'none' },
    });
    try {
      const staff = await createStaffMemberFixture(withEmail, { roles: ['front_desk'] });
      const auth = await authHeaderForPerson(withEmail, staff.personId);
      const children: string[] = [];
      for (const verified of [true, false, null]) {
        const { guardian, child } = await family({ account: false }, withEmail);
        children.push(child);
        if (verified === null) continue;
        await createContactPointFixture(withEmail, {
          personId: guardian,
          kind: 'email',
          value: `${guardian}@example.test`,
          verified,
        });
      }
      const res = await withEmail.http
        .post('/v1/notification-audience-counts')
        .set(auth)
        .send({ kind: 'cancellation', audience: { subjectPersonIds: children } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ count: 3, noAccount: 3, unreachable: 2 });
      expect(
        (res.body.channels as Array<{ channel: string }>).find((c) => c.channel === 'email'),
      ).toMatchObject({ available: true, reachable: 1, noAddress: 2 });
    } finally {
      await withEmail.close();
    }
  }, 60_000);

  it('SPK-COMMS-004, SPK-UX-006: the copy of a person without an account waits instead of being "delivered", and the front desk gets one item naming whom to call', async () => {
    const signedUp = await family({ account: true });
    const a = await family({ account: false });
    const b = await family({ account: false });
    const n = await composeAndDispatch(t.app, system, canceled([signedUp.child, a.child, b.child]));
    const recipients = await t.db
      .selectFrom('notification_recipients')
      .select(['id', 'person_id'])
      .where('notification_id', '=', n.id)
      .execute();
    const attempts = await attemptsOf(t.db, org, n.id);
    const of = (personId: string) =>
      attempts.find((x) => x.recipient_id === recipients.find((r) => r.person_id === personId)?.id);
    expect(of(signedUp.guardian)).toMatchObject({ channel: 'in_app', status: 'delivered' });
    for (const guardian of [a.guardian, b.guardian]) {
      expect(of(guardian)).toMatchObject({
        channel: 'in_app',
        status: 'queued',
        delivered_at: null,
        attempted_at: null,
      });
    }
    // The worker leaves it alone: nothing is handed to anyone.
    expect((await deliverQueued(t.app)).claimed).toBe(0);

    const items = await itemsOf(n.id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: 'open', owner_queue: 'front_desk' });
    expect(items[0]?.title).toBe(
      'Call 2 people: "Canceled: U10 practice" cannot reach them, they have no account',
    );
    expect((items[0]?.details as { recipientIds: string[] }).recipientIds).toHaveLength(2);
  });

  it('SPK-COMMS-004, SPK-UX-006: with push alone, a person without an account is still somebody to call', async () => {
    const pushOnly = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: '2026-11-02T18:00:00Z',
      env: { MESSAGING_EMAIL_PROVIDER: 'none', MESSAGING_SMS_PROVIDER: 'none' },
    });
    try {
      const signedUp = await family({ account: true }, pushOnly);
      const notSignedUp = await family({ account: false }, pushOnly);
      const n = await composeAndDispatch(
        pushOnly.app,
        systemPrincipal(pushOnly.organizationId, 'test'),
        canceled([signedUp.child, notSignedUp.child]),
      );
      await deliverQueued(pushOnly.app);
      const { items } = await pushOnly.app
        .get(OperationalExceptions)
        .list(pushOnly.organizationId, { category: NOT_REACHABLE_EXCEPTION, affectedId: n.id });
      expect(items.map((i) => i.title)).toEqual([
        'Call 1 person: "Canceled: U10 practice" cannot reach them, they have no account',
      ]);
    } finally {
      await pushOnly.close();
    }
  }, 60_000);

  it('SPK-UX-006: a notice that can wait raises nothing for the front desk', async () => {
    const { child } = await family({ account: false });
    const n = await composeAndDispatch(
      t.app,
      system,
      canceled([child], { kind: 'result_published', title: 'Result', body: '2 to 1' }),
    );
    expect(await itemsOf(n.id)).toEqual([]);
    expect(await notSeen(n.id)).toMatchObject({ worthACall: false, people: [] });
  });

  it('SPK-COMMS-004: signing up delivers what waited, once, and closes the item when nobody is left', async () => {
    const a = await family({ account: false });
    const b = await family({ account: false });
    const n = await composeAndDispatch(t.app, system, canceled([a.child, b.child]));
    await linkAccount(a.guardian);
    await dispatchOutbox(t.app);
    const inbox = await t.http
      .get('/v1/me/inbox')
      .set(await authHeaderForPerson(t, a.guardian))
      .expect(200);
    expect(inbox.body.items).toHaveLength(1);
    expect(inbox.body.items[0]).toMatchObject({ notificationId: n.id, status: 'delivered' });
    expect((await attemptsOf(t.db, org, n.id)).map((x) => x.status).sort()).toEqual([
      'delivered',
      'queued',
    ]);
    expect((await itemsOf(n.id))[0]?.status).toBe('open');

    await linkAccount(b.guardian);
    await dispatchOutbox(t.app);
    expect((await attemptsOf(t.db, org, n.id)).map((x) => x.status)).toEqual([
      'delivered',
      'delivered',
    ]);
    expect((await itemsOf(n.id))[0]?.status).toBe('resolved');
  });

  it('SPK-COMMS-004: a notice going out while the person signs up is not left waiting (PGlite and TEST_DATABASE_URL)', async () => {
    const { guardian, child } = await family({ account: false });
    const notifications = t.app.get(NotificationsService);
    const n = await notifications.composeAndQueue(system, canceled([child]), null);
    let sent = (): void => undefined;
    const sending = new Promise<void>((resolve) => (sent = resolve));
    // The account is linked, and its follow-up runs, before the sending is committed.
    const signedUp = (async () => {
      await sending;
      await createAccountFixture(t, { personId: guardian });
      await t.app
        .get(UnitOfWork)
        .run(({ trx }) => t.app.get(WaitingNotices).deliverTo(trx, org, guardian, null));
    })();
    await t.app.get(UnitOfWork).run(async ({ trx }) => {
      await notifications.dispatch(trx, org, n.id, null);
      sent();
      if (t.database.concurrent) {
        await Promise.race([signedUp, new Promise((resolve) => setTimeout(resolve, 1_500))]);
      }
    });
    await signedUp;
    expect((await attemptsOf(t.db, org, n.id)).map((a) => a.status)).toEqual(['delivered']);
    expect((await itemsOf(n.id)).map((i) => i.status)).toEqual(['resolved']);
  });

  it('SPK-UX-003: someone who signs in before that follow-up ran already reads what waited, and the unread count has it', async () => {
    const { guardian, child } = await family({ account: false });
    const n = await composeAndDispatch(t.app, system, canceled([child]));
    await createAccountFixture(t, { personId: guardian }); // signed up; its follow-up has not run
    const auth = await authHeaderForPerson(t, guardian);
    const unread = await t.http.get('/v1/me/inbox/unread-count').set(auth).expect(200);
    expect(unread.body.unread).toBe(1);
    const { body } = await t.http.get('/v1/me/inbox?unreadOnly=true').set(auth).expect(200);
    expect(body.items[0]).toMatchObject({ notificationId: n.id, status: 'delivered' });
    expect(body.items[0].deliveredAt).not.toBeNull();
    const read = await t.http
      .post(`/v1/me/inbox/${body.items[0].attemptId}/read`)
      .set(auth)
      .set('Idempotency-Key', newId())
      .send({ expectedRevision: body.items[0].revision });
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body.status).toBe('read');
    expect((await attemptsOf(t.db, org, n.id))[0]).toMatchObject({ status: 'read' });
  });

  /** The guardian may no longer hear about the child (a review took the access away). */
  const loseAccess = async (guardian: string, child: string): Promise<void> => {
    await t.db
      .updateTable('access_grants')
      .set({
        revoked_at: t.clock.now(),
        revoked_by: JSON.stringify({ kind: 'system' }),
        revocation_reason: 'test',
      })
      .where('organization_id', '=', org)
      .where('subject_person_id', '=', child)
      .execute();
    await t.app.get(UnitOfWork).run(({ trx }) =>
      t.app.get(Outbox).enqueue(trx, IdentityEvents.accessRestricted, {
        organizationId: org,
        aggregateType: 'person',
        aggregateId: child,
        payload: {
          reviewId: newId(),
          subjectPersonId: child,
          grantIds: [],
          actorPersonIds: [guardian],
        },
      }),
    );
    await dispatchOutbox(t.app);
  };

  it('SPK-IAM-006: a waiting copy is withdrawn when the person loses the right to receive it', async () => {
    const { guardian, child } = await family({ account: false });
    const other = await family({ account: false });
    const n = await composeAndDispatch(t.app, system, canceled([child]));
    const both = await composeAndDispatch(t.app, system, canceled([child, other.child]));
    await loseAccess(guardian, child);
    expect((await attemptsOf(t.db, org, n.id))[0]).toMatchObject({
      status: 'failed',
      failure_code: 'RECIPIENT_REVOKED',
    });
    // Nobody is left to call about the first notice; somebody still is about the second.
    expect((await itemsOf(n.id)).map((i) => i.status)).toEqual(['resolved']);
    expect((await itemsOf(both.id)).map((i) => i.status)).toEqual(['open']);
    await linkAccount(guardian);
    await dispatchOutbox(t.app);
    const inbox = await t.http.get('/v1/me/inbox').set(await authHeaderForPerson(t, guardian));
    expect(inbox.status).toBe(200);
    expect(inbox.body.items).toEqual([]);
  });

  it('SPK-UX-006, SPK-IAM-003: "not seen yet" names who has not opened the notice, why, and their phone only to a reader who may open their record', async () => {
    const reads = await family({ account: true, phone: '+17025550101' });
    const ignores = await family({ account: true, phone: '+17025550102' });
    const cannot = await family({ account: false, phone: '+17025550103' });
    const n = await composeAndDispatch(
      t.app,
      system,
      canceled([reads.child, ignores.child, cannot.child]),
    );
    const auth = await authHeaderForPerson(t, reads.guardian);
    const inbox = await t.http.get('/v1/me/inbox').set(auth).expect(200);
    await t.http
      .post(`/v1/me/inbox/${inbox.body.items[0].attemptId}/read`)
      .set(auth)
      .set('Idempotency-Key', newId())
      .send({})
      .expect(200);

    const list = await notSeen(n.id);
    expect(list).toMatchObject({ worthACall: true, total: 2 });
    expect(list.people.map((p) => [p.personId, p.reason, p.phones])).toEqual([
      [cannot.guardian, 'no_account', ['+17025550103']],
      [ignores.guardian, 'not_opened', ['+17025550102']],
    ]);
    expect(list.people.every((p) => p.displayName !== null)).toBe(true);

    // A role that reads notices but not people's records sees who, not the number.
    const facilities = await createStaffMemberFixture(t, { roles: ['facilities_operator'] });
    const limited = await notSeen(n.id, await authHeaderForPerson(t, facilities.personId));
    expect(limited.people.map((p) => p.phones)).toEqual([null, null]);
    // A customer cannot read the list at all.
    const refused = await t.http.get(`/v1/notifications/${n.id}/not-seen`).set(auth);
    expect(refused.status).toBe(403);
  });

  it('SPK-IAM-006, §4.7 invariant 10: staff are not told to call somebody who may no longer hear about the child', async () => {
    const lost = await family({ account: true, phone: '+17025550111' });
    const keeps = await family({ account: true });
    const about = canceled([lost.child, keeps.child]);
    const n = await composeAndDispatch(t.app, system, about);
    // In the inbox already, so nothing can be recalled and the record keeps saying who got it.
    expect((await notSeen(n.id)).total).toBe(2);
    await loseAccess(lost.guardian, lost.child);
    const list = await notSeen(n.id);
    expect(list.total).toBe(1);
    expect(list.people.map((p) => p.personId)).toEqual([keeps.guardian]);
  });

  it('SPK-COMMS-005: people are not called about a notice a newer one replaced', async () => {
    const { child } = await family({ account: false });
    const subject = { type: 'event', id: newId() };
    const moved = await composeAndDispatch(
      t.app,
      system,
      canceled([child], { kind: 'schedule_changed', title: 'Moved', subject }),
    );
    expect((await notSeen(moved.id)).total).toBe(1);
    await composeAndDispatch(t.app, system, canceled([child], { subject }));
    expect(await notSeen(moved.id)).toMatchObject({ worthACall: false, total: 0 });
  });

  it('SPK-IAM-007: an account counts for the person it is linked to and for anyone merged into them; a disabled one counts for nobody', async () => {
    const people = t.app.get(PeopleService);
    const survivor = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: survivor });
    const merged = await createPersonFixture(t, { kind: 'adult' });
    await t.db
      .updateTable('persons')
      .set({ status: 'merged', merged_into_person_id: survivor })
      .where('id', '=', merged)
      .execute();
    const disabled = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: disabled, status: 'disabled' });
    const without = await createPersonFixture(t, { kind: 'adult' });
    const found = await people.personsWithActiveAccount(org, [survivor, merged, disabled, without]);
    expect([...found].sort()).toEqual([survivor, merged].sort());
    expect(await people.personsWithActiveAccount(org, [])).toEqual(new Set());
    expect(await people.personsWithActiveAccount(newId(), [survivor])).toEqual(new Set());
  });
});
