import { newId, type ActivityAttendance, type ExpectedAbsence } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createPersonFixture } from '../../identity';
import {
  EventsService,
  at,
  createScheduledEvent,
  personCommitment,
  seedPitchWithHalves,
} from '../../scheduling';
import { createAssignmentFixture } from '../../workforce';
import {
  TODAY,
  enroll,
  entryTestApp,
  expectPgError,
  family,
  key,
  post,
  program,
  sessionRef,
  staffMember,
  type Actor,
  type Family,
  type Program,
} from './support';

/**
 * PA-19 part 3 (SPK-ENTRY-009, DEC-123; handoff S 2a "Still expected", S 2d): "not coming" as
 * told to the desk. Proposed behaviour behind the `expected_absence` switch; reads stay open.
 */
describe('expected absences (PA-19, SPK-ENTRY-009)', () => {
  let t: TestApp;
  let desk: Actor;
  let manager: Actor;
  let coach: Actor;
  let fam: Family;
  let p: Program;

  beforeAll(async () => {
    t = await entryTestApp();
    await t.enableCapability('expected_absence');
    desk = await staffMember(t, ['front_desk']);
    manager = await staffMember(t, ['program_manager']);
    coach = await staffMember(t, ['coach']);
    fam = await family(t, desk, ['view', 'pay', 'register', 'collect']);
    // 10:00 to 11:00 local today; the clock starts at 09:00 local.
    p = await program(t, manager);
    await enroll(t, p, fam.childA, fam.guardian.personId);
    await enroll(t, p, fam.childB, fam.guardian.personId);
    await createAssignmentFixture(t, {
      targetType: 'session',
      targetId: p.sessionId,
      offeringId: p.offering.offeringId,
      personId: coach.personId,
      kind: 'coach',
      role: 'head_coach',
      status: 'accepted',
      scheduledStart: p.start,
      scheduledEnd: p.end,
    });
  });
  afterAll(async () => {
    await t.close();
  });

  const note = (actor: Actor, personId: string, over: object = {}, idempotencyKey?: string) =>
    post(
      t,
      '/v1/expected-absences',
      actor,
      { personId, activity: sessionRef(p), reasonCode: 'illness', toldBy: 'guardian', ...over },
      idempotencyKey,
    );
  const attendance = async (actor: Actor) =>
    (
      await t.http
        .get(
          `/v1/attendance?activityType=session&activityId=${p.sessionId}&offeringId=${p.offering.offeringId}`,
        )
        .set(actor.header)
    ).body as ActivityAttendance;
  const listed = (actor: Actor) =>
    t.http
      .get(
        `/v1/expected-absences?activityType=session&activityId=${p.sessionId}&offeringId=${p.offering.offeringId}`,
      )
      .set(actor.header);

  it('SPK-ENTRY-009: the desk notes a participant not coming, with a reason and who told them; the coach sees "not coming", never "absent"', async () => {
    const recorded = await note(desk, fam.childA, { toldByPersonId: fam.guardian.personId });
    expect(recorded.status, JSON.stringify(recorded.body)).toBe(201);
    const absence = recorded.body as ExpectedAbsence;
    expect(absence).toMatchObject({
      personId: fam.childA,
      activity: { type: 'session', id: p.sessionId },
      status: 'not_coming',
      reasonCode: 'illness',
      toldBy: 'guardian',
      toldByPersonId: fam.guardian.personId,
      recordedAt: t.clock.now().toISOString(),
      recordedByPersonId: desk.personId,
      withdrawnAt: null,
    });
    // The assigned coach's attendance read names who is not coming, without the reason.
    const seen = await attendance(coach);
    expect(seen.notComing).toEqual([
      {
        personId: fam.childA,
        givenName: 'Ava',
        familyName: expect.any(String),
        displayName: expect.any(String),
        expectedAbsenceId: absence.id,
        recordedAt: absence.recordedAt,
      },
    ]);
    expect(JSON.stringify(seen.notComing)).not.toContain('illness');
    // It is not an observation: nobody is "absent" and nothing was written to attendance.
    expect(seen.people.find((x) => x.personId === fam.childA)).toBeUndefined();
    expect(await t.db.selectFrom('attendance_observations').select('id').execute()).toEqual([]);
    // The desk reads the reason and who told staff; the coach does not.
    const full = await listed(desk);
    expect(full.status).toBe(200);
    expect(full.body.items).toHaveLength(1);
    expect(full.body.items[0]).toMatchObject({ id: absence.id, reasonCode: 'illness' });
    expect((await listed(coach)).status).toBe(403);
    // Audited and announced with codes only.
    const audit = await t.db
      .selectFrom('audit_records')
      .selectAll()
      .where('action', '=', 'entry.record_expected_absence')
      .where('target_id', '=', absence.id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(audit.details)).not.toContain(fam.childA);
    const events = await t.db
      .selectFrom('outbox_events')
      .select(['event_type', 'payload'])
      .where('aggregate_id', '=', absence.id)
      .execute();
    expect(events.map((e) => e.event_type)).toEqual(['entry.expected_absence_changed']);
    expect(JSON.stringify(events[0]!.payload)).not.toContain('illness');
  });

  it('SPK-ENTRY-009: noting it twice keeps one note; taking it back is a new row, and a later note follows it', async () => {
    const again = await note(desk, fam.childA, { reasonCode: 'travel' });
    expect(again.status).toBe(201);
    const standing = again.body as ExpectedAbsence;
    // The standing note is returned as it was recorded.
    expect(standing.reasonCode).toBe('illness');
    expect(
      await t.db
        .selectFrom('expected_absences')
        .select('id')
        .where('person_id', '=', fam.childA)
        .execute(),
    ).toHaveLength(1);

    expect((await post(t, `/v1/expected-absences/${standing.id}/withdraw`, desk, {})).status).toBe(
      400,
    );
    const back = await post(t, `/v1/expected-absences/${standing.id}/withdraw`, manager, {
      reason: 'Feeling better, coming after all',
    });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body).toMatchObject({
      id: standing.id,
      status: 'withdrawn',
      withdrawnAt: t.clock.now().toISOString(),
    });
    // Replay-safe with a new key: already taken back.
    const replay = await post(t, `/v1/expected-absences/${standing.id}/withdraw`, desk, {
      reason: 'again',
    });
    expect(replay.status).toBe(200);
    expect((await attendance(coach)).notComing).toEqual([]);
    expect((await listed(desk)).body.items).toEqual([]);

    t.clock.advance(60_000);
    const later = await note(desk, fam.childA, { reasonCode: 'transport', toldBy: 'participant' });
    expect(later.status).toBe(201);
    expect(later.body.id).not.toBe(standing.id);
    const rows = await t.db
      .selectFrom('expected_absences')
      .select(['id', 'kind', 'corrects_id'])
      .where('person_id', '=', fam.childA)
      .orderBy('recorded_at')
      .orderBy('id')
      .execute();
    expect(rows.map((r) => r.kind)).toEqual(['not_coming', 'withdrawn', 'not_coming']);
    expect(rows[1]!.corrects_id).toBe(rows[0]!.id);
    expect(rows[2]!.corrects_id).toBe(rows[1]!.id);
    expect((await attendance(coach)).notComing?.map((n) => n.expectedAbsenceId)).toEqual([
      later.body.id,
    ]);
  });

  it('SPK-ENTRY-009: only desk staff record it; coaches, families and other facilities do not', async () => {
    expect((await note(coach, fam.childB)).status).toBe(403);
    // A guardian does not write staff notes (their own answer is another feature).
    expect((await note(fam.guardian, fam.childB)).status).toBe(403);
    expect((await listed(fam.guardian)).status).toBe(403);
    // A customer's attendance read of their own child never carries the staff note.
    const own = await t.http
      .get(
        `/v1/attendance?activityType=session&activityId=${p.sessionId}&offeringId=${p.offering.offeringId}&personId=${fam.childA}`,
      )
      .set(fam.guardian.header);
    expect(own.status).toBe(200);
    expect(own.body.notComing).toBeNull();
    // Validation: codes only, no free text about the participant.
    expect((await note(desk, fam.childB, { reasonCode: 'has a fever' })).status).toBe(400);
    expect((await note(desk, fam.childB, { reason: 'has a fever' })).status).toBe(400);
    const nobody = await note(desk, newId());
    expect(nobody.status).toBe(409);
    expect(nobody.body.details).toMatchObject({ code: 'not_expected' });
    expect(
      (await post(t, `/v1/expected-absences/${newId()}/withdraw`, desk, { reason: 'x' })).status,
    ).toBe(404);
  });

  it('SPK-ENTRY-009, §4.14: "not coming" is recorded only for a participant the activity expects; anyone else of the organization is refused exactly like a person who does not exist, and nothing is written', async () => {
    const outside = await family(t, desk, ['view']);
    // A child registered for another program, a child whose registration is not confirmed, an
    // adult with no place in the session, and an id that names nobody.
    const elsewhere = await program(t, manager, { from: '12:00', to: '13:00' });
    await enroll(t, elsewhere, outside.childA, outside.guardian.personId);
    await enroll(t, p, outside.childB, outside.guardian.personId, { status: 'pending' });
    const before = await t.db.selectFrom('expected_absences').select('id').execute();
    const answers: unknown[] = [];
    for (const personId of [outside.childA, outside.childB, outside.guardian.personId, newId()]) {
      const refused = await note(desk, personId);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.code).toBe('RESOURCE_CONFLICT');
      expect(refused.body.details).toEqual({ code: 'not_expected' });
      expect(JSON.stringify(refused.body)).not.toContain(personId);
      answers.push({ message: refused.body.message, details: refused.body.details });
    }
    // One answer for all four: it does not tell who exists.
    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    expect(await t.db.selectFrom('expected_absences').select('id').execute()).toEqual(before);
    const names = (await attendance(coach)).notComing?.map((n) => n.personId) ?? [];
    expect(names).not.toContain(outside.childA);
    expect(names).not.toContain(outside.childB);
    expect(names).not.toContain(outside.guardian.personId);
    // The child of the other program is expected there, and can be noted there.
    const there = await post(t, '/v1/expected-absences', desk, {
      personId: outside.childA,
      activity: sessionRef(elsewhere),
      reasonCode: 'travel',
      toldBy: 'guardian',
    });
    expect(there.status, JSON.stringify(there.body)).toBe(201);
    expect(there.body).toMatchObject({
      personId: outside.childA,
      activity: { type: 'session', id: elsewhere.sessionId },
      status: 'not_coming',
    });
  });

  it('SPK-ENTRY-009: at an event, a committed participant is expected and can be noted not coming; a person with no part in the event cannot', async () => {
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
    });
    const player = await createPersonFixture(t, { kind: 'adult' });
    const bystander = await createPersonFixture(t, { kind: 'adult' });
    const event = await createScheduledEvent(t.app.get(EventsService), {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      resourceIds: [pitch.pitchId],
      start: at(TODAY, '13:00'),
      end: at(TODAY, '14:00'),
      kind: 'practice',
      sourceType: 'program',
      commitments: [personCommitment(player, 'participant')],
    });
    const at13 = (personId: string) =>
      post(t, '/v1/expected-absences', desk, {
        personId,
        activity: { type: 'event', eventId: event.id },
        reasonCode: 'illness',
        toldBy: 'participant',
      });
    const refused = await at13(bystander);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.details).toEqual({ code: 'not_expected' });
    const noted = await at13(player);
    expect(noted.status, JSON.stringify(noted.body)).toBe(201);
    expect(noted.body).toMatchObject({
      personId: player,
      activity: { type: 'event', id: event.id },
      status: 'not_coming',
    });
    expect(
      await t.db
        .selectFrom('expected_absences')
        .select('person_id')
        .where('activity_id', '=', event.id)
        .execute(),
    ).toEqual([{ person_id: player }]);
  });

  it('SPK-ENTRY-009: a participant recorded present cannot be noted not coming, and one who turns up is simply present', async () => {
    const present = await post(t, '/v1/attendance-observations', desk, {
      personId: fam.childB,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(present.status).toBe(201);
    const refused = await note(desk, fam.childB);
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ code: 'already_here' });
    // Child A is noted not coming and then arrives: the observation is recorded as usual.
    const arrived = await post(t, '/v1/attendance-observations', desk, {
      personId: fam.childA,
      activity: sessionRef(p),
      observedState: 'present',
    });
    expect(arrived.status, JSON.stringify(arrived.body)).toBe(201);
    const seen = await attendance(desk);
    expect(seen.people.find((x) => x.personId === fam.childA)?.effectiveState).toBe('present');
    // The note still stands in the record; a screen shows the observed state first.
    expect(seen.notComing?.map((n) => n.personId)).toEqual([fam.childA]);
  });

  it('SPK-ENTRY-009: the database keeps one line of notes per person and activity, append-only', async () => {
    const other = await family(t, desk, ['view']);
    await enroll(t, p, other.childA, other.guardian.personId);
    const first = await note(desk, other.childA);
    expect(first.status).toBe(201);
    const id = first.body.id as string;
    const base = {
      organization_id: t.organizationId,
      facility_id: t.facilityId,
      person_id: other.childA,
      activity_type: 'session' as const,
      activity_id: p.sessionId,
      offering_id: p.offering.offeringId,
      recorded_at: t.clock.now(),
      recorded_by_person_id: desk.personId,
      recorded_by: json({ kind: 'staff' }),
    };
    const noteRow = {
      ...base,
      kind: 'not_coming' as const,
      reason_code: 'other' as const,
      told_by: 'other' as const,
    };
    // A second line for the same person and activity (two live notes).
    await expectPgError(
      t.db
        .insertInto('expected_absences')
        .values({ ...noteRow, id: newId() })
        .execute(),
      '23505',
    );
    const withdrawal = {
      ...base,
      kind: 'withdrawn' as const,
      corrects_id: id,
      correction_reason: 'coming',
    };
    const withdrawalId = newId();
    await t.db
      .insertInto('expected_absences')
      .values({ ...withdrawal, id: withdrawalId })
      .execute();
    // The note is followed at most once.
    await expectPgError(
      t.db
        .insertInto('expected_absences')
        .values({ ...withdrawal, id: newId() })
        .execute(),
      '23505',
    );
    // A following row about another person (it names the withdrawal, which nothing follows yet).
    await expectPgError(
      t.db
        .insertInto('expected_absences')
        .values({ ...noteRow, id: newId(), person_id: other.childB, corrects_id: withdrawalId })
        .execute(),
      '23503',
    );
    // A note without a reason code; a withdrawal without its reason.
    await expectPgError(
      t.db
        .insertInto('expected_absences')
        .values({ ...noteRow, id: newId(), person_id: other.childB, reason_code: null })
        .execute(),
      '23514',
    );
    await expectPgError(
      t.db
        .insertInto('expected_absences')
        .values({ ...withdrawal, id: newId(), correction_reason: null })
        .execute(),
      '23514',
    );
    // Nothing is edited or deleted.
    await expectPgError(
      t.db
        .updateTable('expected_absences')
        .set({ told_by: 'coach' })
        .where('id', '=', id)
        .execute(),
      '23001',
    );
    await expectPgError(
      t.db.deleteFrom('expected_absences').where('id', '=', id).execute(),
      '23001',
    );
  });

  it('SPK-ENTRY-009: eight desks noting the same participant at once leave one standing note', async () => {
    const racing = await family(t, desk, ['view']);
    await enroll(t, p, racing.childA, racing.guardian.personId);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => note(desk, racing.childA, {}, key())),
    );
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(201));
    expect(new Set(results.map((r) => r.body.id as string)).size).toBe(1);
    expect(
      await t.db
        .selectFrom('expected_absences')
        .select('id')
        .where('person_id', '=', racing.childA)
        .execute(),
    ).toHaveLength(1);
  });

  it('SPK-ENTRY-009: with the switch off nothing new is noted, standing notes stay readable, and a note taken earlier can still be taken back (a correction is never gated). Nothing is noted for an activity that is over', async () => {
    const quiet = await family(t, desk, ['view']);
    await enroll(t, p, quiet.childA, quiet.guardian.personId);
    await enroll(t, p, quiet.childB, quiet.guardian.personId);
    const standing = await note(desk, quiet.childA);
    expect(standing.status).toBe(201);
    const standingId = standing.body.id as string;
    await t.disableCapability('expected_absence');
    try {
      // Creating is a new commitment of the capability: refused.
      const refused = await note(desk, quiet.childB);
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({
        code: 'CAPABILITY_DISABLED',
        capability: 'expected_absence',
      });
      expect(
        await t.db
          .selectFrom('expected_absences')
          .select('id')
          .where('person_id', '=', quiet.childB)
          .execute(),
      ).toEqual([]);
      // Reads stay open: the coach still sees the standing note.
      expect((await listed(desk)).body.items.map((i: { id: string }) => i.id)).toContain(
        standingId,
      );
      expect((await attendance(coach)).notComing?.map((n) => n.personId)).toContain(quiet.childA);
      // The correction succeeds with the switch off, audited and announced as always.
      const back = await post(t, `/v1/expected-absences/${standingId}/withdraw`, desk, {
        reason: 'Coming after all',
      });
      expect(back.status, JSON.stringify(back.body)).toBe(200);
      expect(back.body).toMatchObject({ id: standingId, status: 'withdrawn' });
      expect((await attendance(coach)).notComing?.map((n) => n.personId)).not.toContain(
        quiet.childA,
      );
      expect((await listed(desk)).body.items.map((i: { id: string }) => i.id)).not.toContain(
        standingId,
      );
      const rows = await t.db
        .selectFrom('expected_absences')
        .select(['kind', 'corrects_id'])
        .where('person_id', '=', quiet.childA)
        .orderBy('recorded_at')
        .orderBy('id')
        .execute();
      expect(rows).toEqual([
        { kind: 'not_coming', corrects_id: null },
        { kind: 'withdrawn', corrects_id: standingId },
      ]);
      const audit = await t.db
        .selectFrom('audit_records')
        .select('reason')
        .where('action', '=', 'entry.withdraw_expected_absence')
        .where('target_id', '=', standingId)
        .execute();
      expect(audit).toEqual([{ reason: 'Coming after all' }]);
      // Still no new note while the switch is off, even for the child just taken back.
      expect((await note(desk, quiet.childA)).status).toBe(403);
    } finally {
      await t.enableCapability('expected_absence');
    }
    // After the session ends attendance is the record.
    t.clock.advance(3 * 3_600_000);
    const late = await note(desk, quiet.childB);
    expect(late.status).toBe(409);
    expect(late.body.details).toMatchObject({ code: 'activity_over' });
  });
});
