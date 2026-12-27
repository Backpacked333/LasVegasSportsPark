import type { AgeBand } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  createOfferingFixture,
  createOfferingSessionFixture,
  createProgramFixture,
} from '../../catalog';
import { EventsService, at, createScheduledEvent, seedPitchWithHalves } from '../../scheduling';
import { createQualificationFixture } from '../testing/workforce-fixtures';
import {
  competitionWorld,
  CONFIGURED_POLICY_ENV,
  post,
  scheduleFixture,
  staffMember,
  workforceTestApp,
  type Actor,
} from './support';

const DAY = '2027-01-21';

/** A program's session on the given day, for the people its age band admits. */
async function sessionFor(t: TestApp, manager: Actor, ageBand: AgeBand, hour = '16') {
  const programId = await createProgramFixture(t, { ageBand });
  const { offeringId } = await createOfferingFixture(t, {
    programId,
    responsibleManagerPersonId: manager.personId,
  });
  const sessionId = await createOfferingSessionFixture(t, {
    offeringId,
    sequence: 1,
    scheduledStart: new Date(at(DAY, `${hour}:00`)),
    scheduledEnd: new Date(at(DAY, `${hour}:45`)),
  });
  return { offeringId, sessionId };
}

const coachFor = (
  session: { offeringId: string; sessionId: string },
  personId: string,
  extra: Record<string, unknown> = {},
) => ({
  personId,
  kind: 'coach',
  targetType: 'session',
  targetId: session.sessionId,
  offeringId: session.offeringId,
  role: 'coach',
  ...extra,
});

/**
 * SPK-STAFF-001, SPK-YOUTH-002: nobody is assigned to a children's session silently without a
 * verified, current background check, whatever they do there. By default staff are warned, before and after the proposal; an
 * organization may refuse such an assignment instead.
 */
describe('the background check of people who work with children (SPK-STAFF-001, SPK-YOUTH-002)', () => {
  let t: TestApp;
  let manager: Actor;
  const under10 = { minAgeYears: 7, maxAgeYears: 9 };

  beforeAll(async () => {
    t = await workforceTestApp();
    manager = await staffMember(t, ['program_manager']);
  });
  afterAll(async () => {
    await t?.close();
  });

  const ask = async (session: Awaited<ReturnType<typeof sessionFor>>, personId: string) =>
    (
      await t.http.get('/v1/assignment-safeguarding').set(manager.header).query({
        personId,
        kind: 'coach',
        targetType: 'session',
        targetId: session.sessionId,
        offeringId: session.offeringId,
      })
    ).body as { required: boolean; status: string | null; message: string | null };

  it('SPK-STAFF-001: missing, unverified and expired checks each warn before and after the proposal, on the list and in the audit record; a valid one does not', async () => {
    const people = {
      safeguarding_missing: await staffMember(t, ['coach']),
      safeguarding_unverified: await staffMember(t, ['coach']),
      safeguarding_expired: await staffMember(t, ['coach']),
      held: await staffMember(t, ['coach']),
    };
    await createQualificationFixture(t, {
      personId: people.safeguarding_unverified.personId,
      kind: 'background_check',
      status: 'pending_verification',
    });
    await createQualificationFixture(t, {
      personId: people.safeguarding_expired.personId,
      kind: 'background_check',
      status: 'verified',
      validTo: new Date(at('2027-01-20', '00:00')),
    });
    await createQualificationFixture(t, {
      personId: people.held.personId,
      kind: 'background_check',
      status: 'verified',
      validTo: new Date(at('2027-06-01', '00:00')),
    });
    const session = await sessionFor(t, manager, under10);
    for (const [expected, coach] of Object.entries(people)) {
      const status = expected.replace('safeguarding_', '');
      const before = await ask(session, coach.personId);
      expect(before).toMatchObject({ required: true, status });
      expect(before.message === null).toBe(status === 'held');

      const created = await post(
        t,
        '/v1/assignments',
        manager,
        coachFor(session, coach.personId, { offer: status !== 'missing' }),
      );
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      const codes = (created.body.warnings as Array<{ code: string }>).map((w) => w.code);
      expect(codes).toEqual(status === 'held' ? [] : [expected]);
      const id = created.body.assignment.id as string;
      const audit = await t.db
        .selectFrom('audit_records')
        .select('details')
        .where('target_id', '=', id)
        .where('action', '=', 'workforce.propose_assignment')
        .executeTakeFirstOrThrow();
      expect((audit.details as { warnings?: string[] }).warnings).toEqual(
        status === 'held' ? undefined : [expected],
      );
      if (status === 'missing') {
        // the later offer of a proposal repeats it: the check may have been recorded meanwhile
        const offered = await post(t, `/v1/assignments/${id}/offer`, manager, {
          expectedRevision: created.body.assignment.revision,
        });
        expect((offered.body.warnings as Array<{ code: string }>).map((w) => w.code)).toEqual([
          expected,
        ]);
        // the coach accepts as before and is told nothing about it
        const accepted = await post(t, `/v1/assignments/${id}/accept`, coach, {
          expectedRevision: offered.body.assignment.revision,
        });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        expect(accepted.body.warnings).toEqual([]);
        const own = await t.http
          .get('/v1/assignments')
          .set(coach.header)
          .query({ personId: coach.personId });
        expect(own.body.items?.[0]?.safeguarding ?? null).toBeNull();
      }
    }
    const listed = await t.http
      .get('/v1/assignments')
      .set(manager.header)
      .query({ targetType: 'session', targetId: session.sessionId });
    const byPerson = new Map(
      (
        listed.body.items as Array<{
          assignment?: never;
          personId: string;
          safeguarding: { status: string } | null;
        }>
      ).map((a) => [a.personId, a.safeguarding?.status]),
    );
    expect(byPerson.get(people.safeguarding_missing.personId)).toBe('missing');
    expect(byPerson.get(people.safeguarding_unverified.personId)).toBe('unverified');
    expect(byPerson.get(people.safeguarding_expired.personId)).toBe('expired');
    expect(byPerson.get(people.held.personId)).toBe('held');
  });

  it('SPK-STAFF-001 / SPK-YOUTH-002: every kind of assignment at a children’s session is asked about, named by the session or by its event; a valid check is silent', async () => {
    const checked = await staffMember(t, ['coach']);
    await createQualificationFixture(t, {
      personId: checked.personId,
      kind: 'background_check',
      status: 'verified',
    });
    const programId = await createProgramFixture(t, { ageBand: under10 });
    const { offeringId } = await createOfferingFixture(t, {
      programId,
      responsibleManagerPersonId: manager.personId,
    });
    for (const [index, kind] of (['supervisor', 'organizer', 'official'] as const).entries()) {
      const day = `2027-02-0${index + 1}`;
      const pitch = await seedPitchWithHalves(t.db, {
        organizationId: t.organizationId,
        facilityId: t.facilityId,
        name: `Pitch ${kind}`,
      });
      const event = await createScheduledEvent(t.app.get(EventsService), {
        organizationId: t.organizationId,
        facilityId: t.facilityId,
        kind: 'session',
        resourceIds: [pitch.pitchId],
        start: at(day, '16:00'),
        end: at(day, '16:45'),
      });
      const sessionId = await createOfferingSessionFixture(t, {
        offeringId,
        sequence: index + 10,
        scheduledStart: new Date(at(day, '16:00')),
        scheduledEnd: new Date(at(day, '16:45')),
        schedulingEventId: event.id,
      });
      const targets = [
        { targetType: 'session', targetId: sessionId, offeringId },
        { targetType: 'event', targetId: event.id },
      ];
      for (const target of targets) {
        const person = await staffMember(t, ['coach', 'official']);
        const asked = await t.http
          .get('/v1/assignment-safeguarding')
          .set(manager.header)
          .query({ personId: person.personId, kind, ...target });
        expect(asked.body, JSON.stringify(asked.body)).toMatchObject({
          required: true,
          enforcement: 'warn',
          status: 'missing',
        });
        const proposal = { kind, role: kind, ...target };
        const created = await post(t, '/v1/assignments', manager, {
          ...proposal,
          personId: person.personId,
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);
        expect(created.body.warnings).toMatchObject([{ code: 'safeguarding_missing' }]);
        const listed = await t.http
          .get('/v1/assignments')
          .set(manager.header)
          .query({ targetType: target.targetType, targetId: target.targetId });
        expect(listed.body.items[0].safeguarding).toMatchObject({ status: 'missing' });
      }
      const fine = await t.http
        .get('/v1/assignment-safeguarding')
        .set(manager.header)
        .query({ personId: checked.personId, kind, ...targets[0] });
      expect(fine.body).toMatchObject({ required: true, status: 'held', message: null });
    }
  });

  it('SPK-YOUTH-002: adults-only programs and the officials of a league game are not asked about', async () => {
    const coach = await staffMember(t, ['coach', 'official']);
    const adults = await sessionFor(t, manager, { minAgeYears: 18 }, '18');
    expect(await ask(adults, coach.personId)).toMatchObject({ required: false, status: null });
    const adultCoach = await post(t, '/v1/assignments', manager, coachFor(adults, coach.personId));
    expect(adultCoach.body.warnings).toEqual([]);
    const world = await competitionWorld(t);
    const game = await scheduleFixture(t, world, { date: '2027-01-23' });
    const referee = await post(t, '/v1/assignments', world.leagueManager, {
      personId: coach.personId,
      kind: 'official',
      targetType: 'fixture',
      targetId: game.fixtureId,
      role: 'referee',
    });
    expect(referee.status, JSON.stringify(referee.body)).toBe(201);
    expect(referee.body.warnings).toEqual([]);
    // a role that may not assign people reads nobody's check
    const desk = await staffMember(t, ['front_desk']);
    const refused = await t.http.get('/v1/assignment-safeguarding').set(desk.header).query({
      personId: coach.personId,
      kind: 'coach',
      targetType: 'session',
      targetId: adults.sessionId,
      offeringId: adults.offeringId,
    });
    expect(refused.status).toBe(403);
  });
});

describe('an organization that refuses unchecked coaches (WORKFORCE_SAFEGUARDING_ENFORCEMENT=block)', () => {
  let t: TestApp;
  let manager: Actor;

  beforeAll(async () => {
    t = await workforceTestApp({
      settings: {
        ...CONFIGURED_POLICY_ENV,
        WORKFORCE_SAFEGUARDING_ENFORCEMENT: 'block',
        WORKFORCE_SAFEGUARDING_QUALIFICATION_KIND: 'child_safety_clearance',
      },
    });
    manager = await staffMember(t, ['program_manager']);
  });
  afterAll(async () => {
    await t?.close();
  });

  it('SPK-STAFF-001: the proposal and the acceptance are refused until the check of the configured kind is verified', async () => {
    const coach = await staffMember(t, ['coach']);
    const session = await sessionFor(t, manager, { maxAgeYears: 12 });
    // another kind of evidence is not the one the organization asks for
    await createQualificationFixture(t, {
      personId: coach.personId,
      kind: 'background_check',
      status: 'verified',
    });
    const refused = await post(t, '/v1/assignments', manager, coachFor(session, coach.personId));
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({
      code: 'ELIGIBILITY_FAILED',
      details: { reasons: [{ code: 'safeguarding_missing', kind: 'child_safety_clearance' }] },
    });
    const none = await t.db
      .selectFrom('assignments')
      .select('id')
      .where('person_id', '=', coach.personId)
      .execute();
    expect(none).toEqual([]);

    const clearanceId = await createQualificationFixture(t, {
      personId: coach.personId,
      kind: 'child_safety_clearance',
      status: 'verified',
    });
    const offered = await post(
      t,
      '/v1/assignments',
      manager,
      coachFor(session, coach.personId, { offer: true }),
    );
    expect(offered.status, JSON.stringify(offered.body)).toBe(201);
    expect(offered.body.warnings).toEqual([]);
    // revoked between the offer and the acceptance
    await t.db
      .updateTable('qualifications')
      .set({
        status: 'revoked',
        status_reason: 'Withdrawn by the provider',
        status_changed_at: t.clock.now(),
      })
      .where('id', '=', clearanceId)
      .execute();
    const late = await post(t, `/v1/assignments/${offered.body.assignment.id}/accept`, coach, {
      expectedRevision: offered.body.assignment.revision,
    });
    expect(late.status).toBe(422);
    expect(late.body.code).toBe('ELIGIBILITY_FAILED');
  });
});
