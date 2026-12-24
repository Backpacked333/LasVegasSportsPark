import { newId } from '@sportspark/contracts';
import {
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  json,
  pgConstraintName,
  pgErrorCode,
  seedOrganization,
  type Db,
} from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import { IdentityModule, createPersonFixture } from '../../identity';

const RESTRICT_VIOLATION = '23001';
const caught = (promise: Promise<unknown>): Promise<unknown> => promise.catch((e: unknown) => e);

/**
 * SPK-COMMS-011 (proposed amendment PA-20), migrations 1077 and 0025: integrity that matters is
 * enforced by the database (engineering conventions, §4.7). Each test proves PostgreSQL refuses
 * the violation whatever a service does.
 */
describe('notification settings: schema invariants (migrations 1077, 0025; SPK-COMMS-011)', () => {
  let t: TestApp;
  let db: Db;
  let org: string;
  let adult: string;
  let child: string;
  const actor = json({ kind: 'system', actorLabel: 'test' });

  beforeAll(async () => {
    t = await createTestApp({ imports: [IdentityModule], clockStart: '2026-12-12T20:00:00Z' });
    db = t.db;
    org = t.organizationId;
    adult = await createPersonFixture(t, { kind: 'adult' });
    child = await createPersonFixture(t, { kind: 'child' });
  });
  afterAll(async () => {
    await t.close();
  });

  const now = () => t.clock.now();
  const later = () => new Date(now().getTime() + 3_600_000);

  const topic = (over: Record<string, unknown> = {}) =>
    db
      .insertInto('notification_topic_preferences')
      .values({
        id: newId(),
        organization_id: org,
        person_id: adult,
        topic: 'reminders',
        enabled: false,
        updated_by: actor,
        ...over,
      } as never)
      .execute();
  const mute = (over: Record<string, unknown> = {}) =>
    db
      .insertInto('notification_participant_mutes')
      .values({
        id: newId(),
        organization_id: org,
        person_id: adult,
        participant_person_id: child,
        muted: true,
        updated_by: actor,
        ...over,
      } as never)
      .execute();
  const quiet = (over: Record<string, unknown> = {}) =>
    db
      .insertInto('notification_quiet_hours')
      .values({
        id: newId(),
        organization_id: org,
        person_id: adult,
        facility_id: t.facilityId,
        enabled: true,
        start_minute: 21 * 60,
        end_minute: 7 * 60,
        updated_by: actor,
        ...over,
      } as never)
      .execute();

  async function notice(): Promise<{ notificationId: string; recipientId: string }> {
    const notificationId = newId();
    await db
      .insertInto('notifications')
      .values({
        id: notificationId,
        organization_id: org,
        facility_id: null,
        kind: 'activity_reminder',
        category: 'operational',
        subject_type: null,
        subject_id: null,
        audience: json({ personIds: [adult] }),
        title: 'Title',
        body: 'Body',
        created_by: actor,
        created_by_person_id: null,
        source_event_id: null,
        scheduled_for: null,
        supersedes_notification_id: null,
        superseded_by_notification_id: null,
        suppression_reason: null,
        queued_at: null,
        dispatched_at: null,
        suppressed_at: null,
        correlation_id: null,
        operation_id: null,
      } as never)
      .execute();
    const recipientId = newId();
    await db
      .insertInto('notification_recipients')
      .values({
        id: recipientId,
        organization_id: org,
        notification_id: notificationId,
        person_id: adult,
        resolved_basis: 'explicit',
        basis_detail: null,
        resolved_at: now(),
        authorized_at: null,
        revoked_at: null,
        revocation_reason: null,
      })
      .execute();
    return { notificationId, recipientId };
  }
  async function attempt(notificationId: string, recipientId: string): Promise<string> {
    const id = newId();
    await db
      .insertInto('delivery_attempts')
      .values({
        id,
        organization_id: org,
        notification_id: notificationId,
        recipient_id: recipientId,
        channel: 'email',
        provider: 'fake-messaging',
        provider_message_id: null,
        status: 'queued',
        queued_at: now(),
        ready_at: now(),
        locked_until: null,
        attempted_at: null,
        accepted_at: null,
        delivered_at: null,
        failed_at: null,
        read_at: null,
        acknowledged_at: null,
        provider_response: null,
        failure_code: null,
        error: null,
      } as never)
      .execute();
    return id;
  }
  const decision = (
    ids: { notificationId: string; recipientId: string },
    over: Record<string, unknown> = {},
  ) =>
    db
      .insertInto('delivery_preference_decisions')
      .values({
        id: newId(),
        organization_id: org,
        notification_id: ids.notificationId,
        recipient_id: ids.recipientId,
        person_id: adult,
        channel: 'email',
        decision: 'not_sent',
        reason: 'topic_off',
        topic: 'reminders',
        delivery_attempt_id: null,
        held_until: null,
        decided_at: now(),
        ...over,
      } as never)
      .execute();

  it('SPK-COMMS-011: changes and cancellations cannot be stored as a switch, nor can "new programs" (it is the promotional category); one row per person and topic', async () => {
    for (const bad of ['changes', 'new_programs', 'everything']) {
      expect(isCheckViolation(await caught(topic({ topic: bad }))), bad).toBe(true);
    }
    await topic();
    const again = await caught(topic({ enabled: true }));
    expect(isUniqueViolation(again)).toBe(true);
  });

  it('SPK-COMMS-011: nobody mutes themself; one row per person and participant', async () => {
    const self = await caught(mute({ participant_person_id: adult }));
    expect(isCheckViolation(self)).toBe(true);
    expect(pgConstraintName(self)).toBe('notification_participant_mutes_not_self');
    await mute();
    expect(isUniqueViolation(await caught(mute({ muted: false })))).toBe(true);
  });

  it('SPK-COMMS-011: quiet hours are minutes of one day with a start and an end that differ; one window per person', async () => {
    for (const bad of [
      { start_minute: -1 },
      { end_minute: 1440 },
      { start_minute: 420, end_minute: 420 },
    ]) {
      expect(isCheckViolation(await caught(quiet(bad))), JSON.stringify(bad)).toBe(true);
    }
    await quiet();
    expect(isUniqueViolation(await caught(quiet({ enabled: false })))).toBe(true);
  });

  it('§4.3: a choice cannot point at another organization’s person or facility', async () => {
    const other = await seedOrganization(db, { slug: `other-${newId()}` });
    const foreign = await createPersonFixture(t, {
      kind: 'child',
      organizationId: other.organizationId,
    });
    expect(isForeignKeyViolation(await caught(topic({ person_id: foreign })))).toBe(true);
    expect(isForeignKeyViolation(await caught(mute({ participant_person_id: foreign })))).toBe(
      true,
    );
    const second = await createPersonFixture(t, { kind: 'adult' });
    expect(
      isForeignKeyViolation(
        await caught(quiet({ person_id: second, facility_id: other.facilityId })),
      ),
    ).toBe(true);
  });

  it('SPK-COMMS-011: a hold names its attempt and a release ahead of the decision, is never for the in-app notice, and only quiet hours hold', async () => {
    const ids = await notice();
    const attemptId = await attempt(ids.notificationId, ids.recipientId);
    const hold = { decision: 'held', reason: 'quiet_hours', delivery_attempt_id: attemptId };
    for (const [bad, constraint] of [
      [{ ...hold, held_until: null }, 'delivery_preference_decisions_hold_facts'],
      [
        { ...hold, held_until: later(), delivery_attempt_id: null },
        'delivery_preference_decisions_hold_facts',
      ],
      [{ ...hold, held_until: later(), reason: 'topic_off' }, null],
      [{ decision: 'not_sent', reason: 'quiet_hours' }, null],
      [{ decision: 'not_sent', reason: 'topic_off', held_until: later() }, null],
      [
        { ...hold, held_until: later(), channel: 'in_app' },
        'delivery_preference_decisions_hold_channel',
      ],
      [{ ...hold, held_until: now() }, 'delivery_preference_decisions_hold_ahead'],
      [{ topic: 'changes' }, null],
    ] as const) {
      const error = await caught(decision(ids, bad));
      expect(isCheckViolation(error), JSON.stringify(bad)).toBe(true);
      if (constraint) expect(pgConstraintName(error)).toBe(constraint);
    }
  });

  it('SPK-COMMS-011: each fact is written once: a hold per attempt and release, a channel not sent per recipient, or per attempt', async () => {
    const ids = await notice();
    const attemptId = await attempt(ids.notificationId, ids.recipientId);
    const until = later();
    const hold = {
      decision: 'held',
      reason: 'quiet_hours',
      delivery_attempt_id: attemptId,
      held_until: until,
    };
    await decision(ids, hold);
    const twice = await caught(decision(ids, hold));
    expect(isUniqueViolation(twice)).toBe(true);
    expect(pgConstraintName(twice)).toBe('delivery_preference_decisions_hold_once');
    // the same attempt held again another night is another fact
    await decision(ids, { ...hold, held_until: new Date(until.getTime() + 86_400_000) });

    await decision(ids);
    const again = await caught(decision(ids, { reason: 'participant_muted' }));
    expect(pgConstraintName(again)).toBe('delivery_preference_decisions_not_sent_recipient_once');
    await decision(ids, { delivery_attempt_id: attemptId });
    const third = await caught(decision(ids, { delivery_attempt_id: attemptId }));
    expect(pgConstraintName(third)).toBe('delivery_preference_decisions_not_sent_attempt_once');
  });

  it('§4.7: a recorded decision is never changed or deleted', async () => {
    const ids = await notice();
    await decision(ids);
    const update = await caught(
      db
        .updateTable('delivery_preference_decisions')
        .set({ reason: 'participant_muted' })
        .where('notification_id', '=', ids.notificationId)
        .execute(),
    );
    const remove = await caught(
      db
        .deleteFrom('delivery_preference_decisions')
        .where('notification_id', '=', ids.notificationId)
        .execute(),
    );
    for (const error of [update, remove]) {
      expect([RESTRICT_VIOLATION, 'P0001']).toContain(pgErrorCode(error));
    }
    const rows = await db
      .selectFrom('delivery_preference_decisions')
      .select('reason')
      .where('notification_id', '=', ids.notificationId)
      .execute();
    expect(rows).toEqual([{ reason: 'topic_off' }]);
  });

  it('ADR-002: the capability switches of PA-20 to PA-22 are storable only with DEC-016 or their own decision record', async () => {
    const row = (capability: string, decision_reference: string) =>
      db
        .insertInto('organization_capabilities')
        .values({
          organization_id: org,
          capability,
          enabled: true,
          decision_reference,
          reason: 'test',
          changed_by: actor,
          changed_at: now(),
          revision: 1,
        } as never)
        .execute();
    for (const [capability, own] of [
      ['notification_topics', 'DEC-124'],
      ['person_colours', 'DEC-125'],
      ['care_note_flags', 'DEC-126'],
      ['pass_symbol', 'DEC-127'],
    ] as const) {
      const wrong = await caught(row(capability, 'DEC-108'));
      expect(isCheckViolation(wrong), capability).toBe(true);
      expect(pgConstraintName(wrong)).toBe('organization_capabilities_applicability');
      await row(capability, own);
    }
    expect(isCheckViolation(await caught(row('profile_pictures', 'DEC-016')))).toBe(true);
  });
});
