import { newId, systemPrincipal, type Principal } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import {
  attemptsOf,
  composeAndDispatch,
  deliverQueued,
  dispatchOutbox,
  fakeProviders,
  type FakeProviders,
} from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

const key = () => `k-${newId()}`;
type Header = { Authorization: string };

/**
 * SPK-COMMS-011 (proposed amendment PA-20; capability `notification_topics`, DEC-124; redesign
 * handoff M 4c): notice topics a person switches, a mute per participant and quiet hours on the
 * facility clock, honoured by delivery. Changes and cancellations always arrive. The facility of
 * the test organization is on America/Los_Angeles; the clock starts at noon there.
 */
describe('notice topics, muted participants and quiet hours (SPK-COMMS-011, PA-20)', () => {
  let t: TestApp;
  let org: string;
  let system: Principal;
  let fakes: FakeProviders;
  let people: OrganizationPeople;
  let parent: Header;
  let secondChild: string;
  let stranger: Header;

  const NOON = '2026-12-12T20:00:00Z'; // 12:00 PST
  const NIGHT = '2026-12-13T06:30:00Z'; // 22:30 PST, inside 21:00 to 07:00
  const MORNING = '2026-12-13T15:00:00Z'; // 07:00 PST

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule],
      principalResolver: 'module',
      clockStart: NOON,
    });
    org = t.organizationId;
    system = systemPrincipal(org, 'test');
    fakes = fakeProviders(t.app);
    people = await createOrganizationPeople(t, { staffRoles: ['general_manager'] });
    parent = await authHeaderForPerson(t, people.adult.personId);
    secondChild = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, {
      actorPersonId: people.adult.personId,
      subjectPersonId: secondChild,
      permissions: ['view', 'receive_messages'],
    });
    const other = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: other });
    stranger = await authHeaderForPerson(t, other);
    await createContactPointFixture(t, {
      personId: people.adult.personId,
      kind: 'email',
      value: 'parent@example.test',
      verified: true,
    });
  });
  beforeEach(() => {
    fakes.email.reset();
    fakes.push.reset();
    t.clock.set(NOON);
  });
  afterAll(async () => {
    await t.close();
  });

  const patch = (body: Record<string, unknown>, as: Header = parent) =>
    t.http.patch('/v1/me/notification-settings').set(as).set('Idempotency-Key', key()).send(body);
  const read = (as: Header = parent) => t.http.get('/v1/me/notification-settings').set(as);
  const emailOf = async (notificationId: string) =>
    (await attemptsOf(t.db, org, notificationId)).filter((a) => a.channel === 'email');
  const inAppOf = async (notificationId: string) =>
    (await attemptsOf(t.db, org, notificationId)).filter((a) => a.channel === 'in_app');
  const decisionsOf = (notificationId: string) =>
    t.db
      .selectFrom('delivery_preference_decisions')
      .selectAll()
      .where('organization_id', '=', org)
      .where('notification_id', '=', notificationId)
      .orderBy('channel')
      .execute();
  const reminderFor = (childId: string, title = 'Practice tomorrow at 5 PM') =>
    composeAndDispatch(t.app, system, {
      kind: 'activity_reminder',
      audience: { subjectPersonIds: [childId] },
      title,
      body: 'Field 2.',
    });
  const changeFor = (childId: string) =>
    composeAndDispatch(t.app, system, {
      kind: 'schedule_changed',
      audience: { subjectPersonIds: [childId] },
      title: 'Saturday moved to Field 4',
      body: 'Same time.',
    });

  describe('with the capability off (ADR-002: nothing changes for an operator who has not accepted it)', () => {
    it('SPK-COMMS-011: the read answers the defaults and who could be muted; a change is refused CAPABILITY_DISABLED and stores nothing', async () => {
      const res = await read().expect(200);
      expect(res.body.topics.map((x: { topic: string }) => x.topic)).toEqual([
        'changes',
        'reminders',
        'coach_requests',
        'results',
        'new_programs',
      ]);
      expect(res.body.topics[0]).toMatchObject({ topic: 'changes', enabled: true, locked: true });
      expect(res.body.topics[0].kinds).toEqual(['cancellation', 'schedule_changed']);
      expect(res.body.topics[1]).toMatchObject({ enabled: true, locked: false });
      expect(res.body.participants).toEqual(
        [people.child.personId, secondChild]
          .sort()
          .map((personId) => ({ personId, muted: false, canMute: true, updatedAt: null })),
      );
      expect(res.body.quietHours).toMatchObject({
        enabled: false,
        start: '21:00',
        end: '07:00',
        stored: false,
        facilityId: null,
      });

      const refused = await patch({ topics: [{ topic: 'reminders', enabled: false }] });
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.details).toMatchObject({
        code: 'CAPABILITY_DISABLED',
        capability: 'notification_topics',
      });
      const stored = await t.db.selectFrom('notification_topic_preferences').selectAll().execute();
      expect(stored).toEqual([]);
    });

    it('SPK-COMMS-011: stored choices do not touch delivery while the switch is off', async () => {
      // A choice stored while the switch was on, then the operator turned it off again.
      await t.db
        .insertInto('notification_topic_preferences')
        .values({
          id: newId(),
          organization_id: org,
          person_id: people.adult.personId,
          topic: 'reminders',
          enabled: false,
          updated_by: JSON.stringify({ kind: 'system' }) as never,
        })
        .execute();
      const n = await reminderFor(people.child.personId);
      expect(await emailOf(n.id)).toMatchObject([{ status: 'queued' }]);
      expect(await decisionsOf(n.id)).toEqual([]);
      await deliverQueued(t.app);
      await t.db.deleteFrom('notification_topic_preferences').execute();
    });
  });

  describe('with the capability on', () => {
    beforeAll(async () => {
      await t.enableCapability('notification_topics');
    });

    it('SPK-COMMS-011: changes and cancellations cannot be named; nobody mutes themself; an empty change is refused', async () => {
      const changes = await patch({ topics: [{ topic: 'changes', enabled: false }] });
      expect(changes.status).toBe(400);
      const self = await patch({
        participants: [{ personId: people.adult.personId, muted: true }],
      });
      expect(self.status).toBe(400);
      expect((await patch({})).status).toBe(400);
    });

    it('SPK-COMMS-011: a topic switched off is not sent on push, email or text, the in-app notice is still written, and the reason is recorded once', async () => {
      const saved = await patch({ topics: [{ topic: 'reminders', enabled: false }] });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.topics[1]).toMatchObject({ topic: 'reminders', enabled: false });

      const n = await reminderFor(people.child.personId);
      expect(await emailOf(n.id)).toEqual([]);
      expect(await inAppOf(n.id)).toMatchObject([{ status: 'delivered' }]);
      const decisions = await decisionsOf(n.id);
      expect(decisions.map((d) => [d.channel, d.decision, d.reason, d.topic])).toEqual([
        ['email', 'not_sent', 'topic_off', 'reminders'],
        ['push', 'not_sent', 'topic_off', 'reminders'],
      ]);
      // a replayed dispatch writes nothing more
      await dispatchOutbox(t.app);
      expect(await decisionsOf(n.id)).toHaveLength(2);
      await deliverQueued(t.app);
      expect(fakes.email.sent).toEqual([]);

      // staff see why (SPK-UX-006)
      const gm = await authHeaderForPerson(t, people.staff.personId);
      const deliveries = await t.http.get(`/v1/notifications/${n.id}/deliveries`).set(gm);
      expect(deliveries.status, JSON.stringify(deliveries.body)).toBe(200);
      expect(deliveries.body.preferenceDecisions).toHaveLength(2);
      expect(deliveries.body.preferenceDecisions[0]).toMatchObject({
        decision: 'not_sent',
        reason: 'topic_off',
        attemptId: null,
        heldUntil: null,
      });

      // an essential change always is delivered
      const change = await changeFor(people.child.personId);
      expect(await emailOf(change.id)).toMatchObject([{ status: 'queued' }]);
      expect(await decisionsOf(change.id)).toEqual([]);
      await deliverQueued(t.app);
      expect(fakes.email.sent.map((s) => s.notificationId)).toEqual([change.id]);

      await patch({ topics: [{ topic: 'reminders', enabled: true }] }).expect(200);
    });

    it('SPK-COMMS-011: muting a participant needs the permission to receive messages for them; an outsider learns nothing', async () => {
      const refused = await patch(
        { participants: [{ personId: people.child.personId, muted: true }] },
        stranger,
      );
      expect(refused.status).toBe(404);
      const unknown = await patch({ participants: [{ personId: newId(), muted: true }] });
      expect(unknown.status).toBe(404);
      expect(await t.db.selectFrom('notification_participant_mutes').selectAll().execute()).toEqual(
        [],
      );
      // the stranger's own read lists nobody
      expect((await read(stranger).expect(200)).body.participants).toEqual([]);
    });

    it('SPK-COMMS-011: a muted participant: nothing about them but changes; their sibling and a notice about both still arrive', async () => {
      const saved = await patch({
        participants: [{ personId: people.child.personId, muted: true }],
      });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(
        saved.body.participants.find(
          (p: { personId: string }) => p.personId === people.child.personId,
        ),
      ).toMatchObject({ muted: true, canMute: true });

      const muted = await reminderFor(people.child.personId);
      expect(await emailOf(muted.id)).toEqual([]);
      expect(await inAppOf(muted.id)).toHaveLength(1);
      expect((await decisionsOf(muted.id)).map((d) => d.reason)).toEqual([
        'participant_muted',
        'participant_muted',
      ]);

      const sibling = await reminderFor(secondChild);
      expect(await emailOf(sibling.id)).toMatchObject([{ status: 'queued' }]);
      const both = await composeAndDispatch(t.app, system, {
        kind: 'activity_reminder',
        audience: { subjectPersonIds: [people.child.personId, secondChild] },
        title: 'Camp starts Monday',
        body: 'Both groups.',
      });
      expect(await emailOf(both.id)).toMatchObject([{ status: 'queued' }]);

      const change = await changeFor(people.child.personId);
      expect(await emailOf(change.id)).toMatchObject([{ status: 'queued' }]);
      // a notice outside every topic (money) is never muted
      const money = await composeAndDispatch(t.app, system, {
        kind: 'payment_attention',
        audience: { subjectPersonIds: [people.child.personId] },
        title: 'A payment needs attention',
        body: 'Open Payments.',
      });
      expect(await emailOf(money.id)).toMatchObject([{ status: 'queued' }]);
      await deliverQueued(t.app);

      // un-muting needs no authority and restores delivery
      await patch({ participants: [{ personId: people.child.personId, muted: false }] }).expect(
        200,
      );
      const after = await reminderFor(people.child.personId);
      expect(await emailOf(after.id)).toMatchObject([{ status: 'queued' }]);
      await deliverQueued(t.app);
    });

    it('SPK-COMMS-011: a choice made after dispatch is honoured at the hand-off: CHANNEL_DISABLED, never handed over, the reason recorded', async () => {
      const n = await reminderFor(people.child.personId);
      const [queued] = await emailOf(n.id);
      expect(queued?.status).toBe('queued');
      await patch({ topics: [{ topic: 'reminders', enabled: false }] }).expect(200);
      await deliverQueued(t.app);
      expect(await emailOf(n.id)).toMatchObject([
        { id: queued?.id, status: 'failed', failure_code: 'CHANNEL_DISABLED' },
      ]);
      expect(fakes.email.sent).toEqual([]);
      const decisions = (await decisionsOf(n.id)).filter((d) => d.channel === 'email');
      expect(decisions).toMatchObject([
        { decision: 'not_sent', reason: 'topic_off', delivery_attempt_id: queued?.id },
      ]);
      // a staff retry is refused while the topic stays off
      const gm = await authHeaderForPerson(t, people.staff.personId);
      const retry = await t.http
        .post(`/v1/delivery-attempts/${queued?.id}/retry`)
        .set(gm)
        .set('Idempotency-Key', key())
        .send({ reason: 'asked by the family' });
      expect(retry.status).toBe(409);
      expect(retry.body.details).toMatchObject({ code: 'CHANNEL_DISABLED', topic: 'reminders' });
      await patch({ topics: [{ topic: 'reminders', enabled: true }] }).expect(200);
    });

    it('SPK-COMMS-011: "new programs" is the promotional category of SPK-COMMS-007: one fact, read and written through both surfaces', async () => {
      const off = await patch({ topics: [{ topic: 'new_programs', enabled: false }] });
      expect(off.status, JSON.stringify(off.body)).toBe(200);
      expect(off.body.topics[4]).toMatchObject({ topic: 'new_programs', enabled: false });
      const prefs = await t.http.get('/v1/me/communication-preferences').set(parent).expect(200);
      expect(
        prefs.body.preferences
          .filter((p: { category: string }) => p.category === 'promotional')
          .map((p: { enabled: boolean }) => p.enabled),
      ).toEqual([false, false, false, false]);
      const promo = await composeAndDispatch(t.app, system, {
        kind: 'staff_broadcast',
        category: 'promotional',
        audience: { subjectPersonIds: [people.adult.personId] },
        title: 'Spring camps are open',
        body: 'Have a look.',
      });
      expect(await attemptsOf(t.db, org, promo.id)).toEqual([]);

      const on = await patch({ topics: [{ topic: 'new_programs', enabled: true }] }).expect(200);
      expect(on.body.topics[4]).toMatchObject({ enabled: true });
      const restored = await t.http.get('/v1/me/communication-preferences').set(parent).expect(200);
      // the organization's default channels for marketing, never more (SPK-COMMS-007: push stays
      // off, and email until the person turns it on themself)
      expect(
        Object.fromEntries(
          restored.body.preferences
            .filter((p: { category: string }) => p.category === 'promotional')
            .map((p: { channel: string; enabled: boolean }) => [p.channel, p.enabled]),
        ),
      ).toEqual({ in_app: true, push: false, email: false, sms: false });
      // An email choice the person made stays when the switch is saved on again.
      await t.http
        .patch('/v1/me/communication-preferences')
        .set(parent)
        .set('Idempotency-Key', newId())
        .send({ preferences: [{ channel: 'email', category: 'promotional', enabled: true }] })
        .expect(200);
      await patch({ topics: [{ topic: 'new_programs', enabled: true }] }).expect(200);
      const kept = await t.http.get('/v1/me/communication-preferences').set(parent).expect(200);
      expect(
        kept.body.preferences.find(
          (p: { category: string; channel: string }) =>
            p.category === 'promotional' && p.channel === 'email',
        ),
      ).toMatchObject({ enabled: true });
    });

    describe('quiet hours on the facility clock', () => {
      it('SPK-COMMS-011: saving quiet hours stores the facility whose clock they follow; equal times are refused', async () => {
        const same = await patch({ quietHours: { enabled: true, start: '07:00', end: '07:00' } });
        expect(same.status).toBe(400);
        const saved = await patch({ quietHours: { enabled: true } });
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        expect(saved.body.quietHours).toMatchObject({
          enabled: true,
          start: '21:00',
          end: '07:00',
          facilityId: t.facilityId,
          timezone: 'America/Los_Angeles',
          stored: true,
        });
      });

      it('SPK-COMMS-011: a reminder inside quiet hours is held until they end, the hold is a fact, and the worker releases it once', async () => {
        t.clock.set(NIGHT);
        const n = await reminderFor(people.child.personId);
        const [held] = await emailOf(n.id);
        expect(held).toMatchObject({ status: 'queued' });
        expect(new Date(held?.ready_at as Date).toISOString()).toBe('2026-12-13T15:00:00.000Z');
        // the in-app notice is written at once
        expect(await inAppOf(n.id)).toMatchObject([{ status: 'delivered' }]);
        const facts = (await decisionsOf(n.id)).filter((d) => d.channel === 'email');
        expect(facts).toMatchObject([
          { decision: 'held', reason: 'quiet_hours', delivery_attempt_id: held?.id },
        ]);
        expect(new Date(facts[0]?.held_until as Date).toISOString()).toBe(
          '2026-12-13T15:00:00.000Z',
        );

        // during the night the worker claims nothing
        await deliverQueued(t.app);
        expect(fakes.email.sent).toEqual([]);
        t.clock.set('2026-12-13T14:59:00Z');
        await deliverQueued(t.app);
        expect(fakes.email.sent).toEqual([]);

        // at the end of the window it is handed over exactly once, however often the worker runs
        t.clock.set(MORNING);
        await deliverQueued(t.app);
        await deliverQueued(t.app);
        expect(fakes.email.sent.map((s) => s.attemptId)).toEqual([held?.id]);
        expect(await emailOf(n.id)).toMatchObject([{ status: 'provider_accepted' }]);
        expect((await decisionsOf(n.id)).filter((d) => d.decision === 'held')).toHaveLength(2);

        const gm = await authHeaderForPerson(t, people.staff.personId);
        const deliveries = await t.http.get(`/v1/notifications/${n.id}/deliveries`).set(gm);
        expect(
          deliveries.body.preferenceDecisions.find(
            (d: { channel: string }) => d.channel === 'email',
          ),
        ).toMatchObject({
          decision: 'held',
          reason: 'quiet_hours',
          heldUntil: '2026-12-13T15:00:00.000Z',
          attemptId: held?.id,
        });
      });

      it('SPK-COMMS-011: a change or cancellation, and a notice outside every topic, are never held', async () => {
        t.clock.set(NIGHT);
        const change = await changeFor(people.child.personId);
        const [attempt] = await emailOf(change.id);
        expect(new Date(attempt?.ready_at as Date).toISOString()).toBe(
          new Date(NIGHT).toISOString(),
        );
        expect(await decisionsOf(change.id)).toEqual([]);
        await deliverQueued(t.app);
        expect(fakes.email.sent.map((s) => s.notificationId)).toEqual([change.id]);
      });

      it('SPK-COMMS-011: an attempt that becomes ready inside quiet hours (queued before them, or a retry) goes back to waiting, once', async () => {
        // queued at noon, the worker first runs at night
        const n = await reminderFor(people.child.personId);
        const [queued] = await emailOf(n.id);
        expect(new Date(queued?.ready_at as Date).toISOString()).toBe(new Date(NOON).toISOString());
        t.clock.set(NIGHT);
        await deliverQueued(t.app);
        await deliverQueued(t.app);
        expect(fakes.email.sent).toEqual([]);
        const [waiting] = await emailOf(n.id);
        expect(waiting).toMatchObject({ id: queued?.id, status: 'queued', locked_until: null });
        expect(new Date(waiting?.ready_at as Date).toISOString()).toBe('2026-12-13T15:00:00.000Z');
        expect(
          (await decisionsOf(n.id)).filter((d) => d.decision === 'held' && d.channel === 'email'),
        ).toHaveLength(1);
        t.clock.set(MORNING);
        await deliverQueued(t.app);
        expect(fakes.email.sent.map((s) => s.attemptId)).toEqual([queued?.id]);
      });

      it('SPK-COMMS-011: a notice held overnight is not sent when its topic was switched off before the morning', async () => {
        t.clock.set(NIGHT);
        const n = await reminderFor(people.child.personId);
        await patch({ topics: [{ topic: 'reminders', enabled: false }] }).expect(200);
        t.clock.set(MORNING);
        await deliverQueued(t.app);
        expect(fakes.email.sent).toEqual([]);
        expect(await emailOf(n.id)).toMatchObject([
          { status: 'failed', failure_code: 'CHANNEL_DISABLED' },
        ]);
        await patch({ topics: [{ topic: 'reminders', enabled: true }] }).expect(200);
      });

      it('SPK-COMMS-011: switched off, nothing is held', async () => {
        await patch({ quietHours: { enabled: false } }).expect(200);
        t.clock.set(NIGHT);
        const n = await reminderFor(people.child.personId);
        const [attempt] = await emailOf(n.id);
        expect(new Date(attempt?.ready_at as Date).toISOString()).toBe(
          new Date(NIGHT).toISOString(),
        );
        await deliverQueued(t.app);
      });
    });

    it('SPK-COMMS-011: every change is audited without naming a child in words, and announced as an event', async () => {
      await patch({ participants: [{ personId: secondChild, muted: true }] }).expect(200);
      const audits = await t.db
        .selectFrom('audit_records')
        .select(['action', 'target_type', 'target_id', 'details'])
        .where('organization_id', '=', org)
        .where('action', '=', 'communications.manage_notification_settings')
        .execute();
      const audit = audits.find(
        (a) =>
          'participants' in (a.details as Record<string, unknown>) &&
          JSON.stringify(a.details).includes(secondChild),
      );
      expect(audit).toMatchObject({
        target_type: 'notification_settings',
        target_id: people.adult.personId,
        details: { participants: [{ personId: secondChild, muted: true }] },
      });
      const events = await t.db
        .selectFrom('outbox_events')
        .select('payload')
        .where('organization_id', '=', org)
        .where('event_type', '=', 'communications.notification_settings_changed')
        .execute();
      expect(events.map((e) => e.payload)).toContainEqual({
        personId: people.adult.personId,
        topics: [],
        participants: 1,
        quietHours: false,
      });
      await patch({ participants: [{ personId: secondChild, muted: false }] }).expect(200);
    });
  });
});
