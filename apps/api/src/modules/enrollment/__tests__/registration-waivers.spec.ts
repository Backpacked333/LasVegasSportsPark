import { newId } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  createAcknowledgmentFixture,
  createOfferingSessionFixture,
  createPolicyVersionFixture,
  fixtureWaiverContent,
  requireWaiverFixture,
} from '../../catalog';
import {
  addRosterMemberFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition/testing/competition-fixtures';
import { createPersonFixture, createRelationshipFixture } from '../../identity';
import { CompetitionFormsCheck } from '../services/competition-forms-check';
import {
  createEnrollmentFixture,
  createSessionBookingFixture,
} from '../testing/enrollment-fixtures';
import {
  acknowledge,
  adult,
  basketWith,
  child,
  drain,
  enrollmentTestApp,
  key,
  offering,
  post,
  staff,
  type Actor,
  type OfferingSetup,
} from './support';

const LONG_AGO = new Date('2026-01-01T00:00:00Z');
const waiverKey = () => `waiver-${newId().slice(-8)}`;

interface Reason {
  code: string;
  severity: string;
  message: string;
  source: { type: string; id: string | null };
  requiredAction: string;
}

/**
 * The liability waiver at registration and on rosters (SPK-REG-011, proposed amendment PA-01;
 * capability `liability_waivers`, DEC-095). Each test approves its own waiver version, so warn or
 * block, re-acceptance and renewal are that version's content and never a system constant.
 */
describe('registration and roster readiness with required waivers (SPK-REG-011, proposed)', () => {
  let t: TestApp;
  let parent: Actor;
  let manager: Actor;
  let forms: CompetitionFormsCheck;

  const waiver = (
    policyKey: string,
    rule: Parameters<typeof fixtureWaiverContent>[0] = {},
    over: { version?: number; effectiveFrom?: Date } = {},
  ) =>
    createPolicyVersionFixture(t, {
      kind: 'waiver',
      key: policyKey,
      title: 'Liability waiver',
      version: over.version ?? 1,
      effectiveFrom: over.effectiveFrom ?? LONG_AGO,
      content: fixtureWaiverContent(rule),
    });
  const offeringRequiring = async (policyKey: string): Promise<OfferingSetup> => {
    const setup = await offering(t);
    await requireWaiverFixture(t, { offeringId: setup.offeringId, policyKey });
    return setup;
  };
  const apply = async (setup: OfferingSetup, participant: string) => {
    const res = await post(t, '/v1/applications', parent.header, {
      offeringId: setup.offeringId,
      participantPersonId: participant,
      intent: 'youth',
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body as {
      status: string;
      eligibility: { eligible: boolean; reasons: Reason[]; alternatives: Array<{ kind: string }> };
    };
  };
  const waiverReasons = (body: { eligibility: { reasons: Reason[] } }) =>
    body.eligibility.reasons.filter((r) => r.code.startsWith('waiver_'));

  beforeAll(async () => {
    t = await enrollmentTestApp({ capabilities: ['pickup_sessions', 'liability_waivers'] });
    parent = await adult(t);
    manager = await staff(t, ['program_manager']);
    forms = t.app.get(CompetitionFormsCheck);
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-REG-011: a waiver is needed by a child who is registered, booked or on a team now, and by nobody who is registered for nothing', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey);
    const needed = async (personId: string) => {
      const res = await t.http.get(`/v1/people/${personId}/waivers`).set(parent.header);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const mine = (
        res.body.waivers as Array<{ policyKey: string; status: string; needed: boolean | null }>
      ).find((w) => w.policyKey === policyKey);
      expect(mine?.status).toBe('missing');
      return mine?.needed;
    };
    const today = t.clock.now();
    const days = (n: number) => new Date(today.getTime() + n * 86_400_000);
    const date = (n: number) => days(n).toISOString().slice(0, 10);
    const requiring = async (startsOn: string, endsOn: string) => {
      const setup = await offering(t, { startsOn, endsOn });
      await requireWaiverFixture(t, { offeringId: setup.offeringId, policyKey });
      return setup.offeringId;
    };
    const running = await requiring(date(-30), date(0));
    const over = await requiring(date(-60), date(-3));
    const without = (await offering(t)).offeringId;

    const nothing = await child(t, [parent]);
    expect(await needed(nothing)).toBe(false);

    // A registration: while it stands and the activity has not ended (its last day included).
    const registered = async (offeringId: string, status?: 'pending' | 'canceled') => {
      const kid = await child(t, [parent]);
      await createEnrollmentFixture(t, { offeringId, participantPersonId: kid, status });
      return needed(kid);
    };
    expect(await registered(running)).toBe(true);
    expect(await registered(running, 'pending')).toBe(true);
    expect(await registered(running, 'canceled')).toBe(false);
    expect(await registered(over)).toBe(false);
    expect(await registered(without)).toBe(false);

    // An application that waits for a decision counts too.
    const applicant = await child(t, [parent]);
    const blocking = waiverKey();
    await waiver(blocking, { enforcement: 'block' });
    const open = await offeringRequiring(policyKey);
    await requireWaiverFixture(t, { offeringId: open.offeringId, policyKey: blocking });
    expect((await apply(open, applicant)).status).toBe('submitted');
    expect(await needed(applicant)).toBe(true);

    // A booked session: until it is over.
    const booked = async (from: number) => {
      const kid = await child(t, [parent]);
      const times = { scheduledStart: days(from), scheduledEnd: days(from + 0.05) };
      const sessionId = await createOfferingSessionFixture(t, {
        offeringId: running,
        sequence: from + 10,
        ...times,
      });
      await createSessionBookingFixture(t, {
        offeringId: running,
        sessionId,
        participantPersonId: kid,
        ...times,
      });
      return needed(kid);
    };
    expect(await booked(2)).toBe(true);
    expect(await booked(-2)).toBe(false);

    // A place on a team: the season's registration offering, for its players and while it runs.
    const team = async (startsOn: string, endsOn: string, playerId: string) => {
      const { seasonId } = await createSeasonFixture(t, {
        startsOn,
        endsOn,
        registrationOfferingRef: await requiring(startsOn, endsOn),
      });
      const { teamEntryId } = await createTeamEntryFixture(t, {
        seasonId,
        captainPersonId: parent.personId,
      });
      await addRosterMemberFixture(t, { teamEntryId, personId: playerId });
    };
    const player = await child(t, [parent]);
    await team(date(-90), date(-3), player);
    expect(await needed(player)).toBe(false);
    await team(date(-3), date(30), player);
    expect(await needed(player)).toBe(true);
    // The captain who is not on the roster plays in no game.
    expect(await needed(parent.personId)).toBe(false);
  });

  /** Whether the person still needs the waiver, as the family's app reads it. */
  const neededNow = async (personId: string, policyKey: string) => {
    const res = await t.http.get(`/v1/people/${personId}/waivers`).set(parent.header);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const listed = res.body.waivers as Array<{ policyKey: string; needed: boolean | null }>;
    return listed.find((w) => w.policyKey === policyKey)?.needed;
  };

  it('SPK-REG-011, SPK-IAM-007: after two records of one child are merged, the kept record still needs what the other one is registered for or plays in', async () => {
    const administrator = await staff(t, ['system_administrator']);
    const mergeInto = async (survivor: string, merged: string) => {
      const flagged = await post(t, '/v1/duplicate-candidates', administrator.header, {
        personAId: survivor,
        personBId: merged,
        reasons: ['same name and date of birth'],
        score: 90,
      });
      expect(flagged.status, JSON.stringify(flagged.body)).toBe(201);
      const done = await post(
        t,
        `/v1/duplicate-candidates/${flagged.body.id as string}/merge`,
        administrator.header,
        { survivorPersonId: survivor, reason: 'Confirmed with the family at the desk' },
      );
      expect(done.status, JSON.stringify(done.body)).toBe(201);
      await drain(t);
    };
    const policyKey = waiverKey();
    await waiver(policyKey);
    const { offeringId } = await offeringRequiring(policyKey);

    const kept = await child(t, [parent]);
    const twin = await child(t, [parent]);
    await createEnrollmentFixture(t, { offeringId, participantPersonId: twin });
    expect(await neededNow(kept, policyKey)).toBe(false);
    await mergeInto(kept, twin);
    expect(await neededNow(kept, policyKey)).toBe(true);

    const player = await child(t, [parent]);
    const double = await child(t, [parent]);
    const { seasonId } = await createSeasonFixture(t, { registrationOfferingRef: offeringId });
    const { teamEntryId } = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: parent.personId,
    });
    await addRosterMemberFixture(t, { teamEntryId, personId: double });
    expect(await neededNow(player, policyKey)).toBe(false);
    await mergeInto(player, double);
    expect(await neededNow(player, policyKey)).toBe(true);
  });

  it('SPK-REG-011: a waiver is needed for a place reserved to be paid at the desk and for a trial without a date, until they end', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey);
    const { offeringId } = await offeringRequiring(policyKey);
    const reserved = await child(t, [parent]);
    const { id: basketId } = await basketWith(t, parent, [
      { participantPersonId: reserved, offeringId },
    ]);
    const now = t.clock.now();
    // A cart nobody reserved is no reservation yet.
    expect(await neededNow(reserved, policyKey)).toBe(false);
    const reservationId = newId();
    await t.db
      .insertInto('desk_reservations')
      .values({
        id: reservationId,
        organization_id: t.organizationId,
        basket_id: basketId,
        facility_id: t.facilityId,
        code: `W${reservationId
          .slice(-5)
          .toUpperCase()
          .replace(/[01OI]/g, 'X')}`,
        reserved_at: now,
        pay_by: new Date(now.getTime() + 86_400_000),
        reserved_by: json({}),
        reserved_by_person_id: parent.personId,
        closed_at: null,
        closed_by: null,
        close_reason: null,
      })
      .execute();
    expect(await neededNow(reserved, policyKey)).toBe(true);
    await t.db
      .updateTable('desk_reservations')
      .set({ status: 'released', closed_at: now, closed_by: 'customer' })
      .where('id', '=', reservationId)
      .execute();
    expect(await neededNow(reserved, policyKey)).toBe(false);

    const trying = await child(t, [parent]);
    const tryout = await offering(t, { kind: 'trial', basePriceMinor: 0 });
    await requireWaiverFixture(t, { offeringId: tryout.offeringId, policyKey });
    await acknowledge(t, tryout, trying, parent.personId);
    const trial = await post(t, '/v1/trial-participations', parent.header, {
      offeringId: tryout.offeringId,
      participantPersonId: trying,
      followUpConsent: false,
    });
    expect(trial.status, JSON.stringify(trial.body)).toBe(201);
    expect(await neededNow(trying, policyKey)).toBe(true);
    await t.db
      .updateTable('trial_participations')
      .set({ status: 'canceled', canceled_at: now })
      .where('id', '=', trial.body.id as string)
      .execute();
    expect(await neededNow(trying, policyKey)).toBe(false);
  });

  it('SPK-REG-011: registration shows a missing waiver as a warning when the approved rule warns, and the application is still accepted', async () => {
    const policyKey = waiverKey();
    const version = await waiver(policyKey, { enforcement: 'warn' });
    const setup = await offeringRequiring(policyKey);
    const kid = await child(t, [parent]);
    const body = await apply(setup, kid);
    expect(body.status).toBe('accepted');
    expect(body.eligibility.eligible).toBe(true);
    expect(waiverReasons(body)).toEqual([
      {
        code: 'waiver_missing',
        severity: 'warning',
        message:
          '"Liability waiver" has not been accepted for the participant; the participant or a guardian should accept it.',
        source: { type: 'waiver', id: version },
        requiredAction: 'accept_waiver',
      },
    ]);
    expect(body.eligibility.alternatives.map((a) => a.kind)).toContain('complete_acknowledgment');
  });

  it('SPK-REG-011: registration blocks on a missing waiver when the approved rule blocks, until it is accepted or a permitted override is recorded', async () => {
    const policyKey = waiverKey();
    const version = await waiver(policyKey, {
      enforcement: 'block',
      overrideRoles: ['program_manager'],
    });
    const setup = await offeringRequiring(policyKey);
    const blocked = await child(t, [parent]);
    const refused = await apply(setup, blocked);
    expect(refused.eligibility.eligible).toBe(false);
    expect(refused.status).toBe('submitted');
    expect(waiverReasons(refused)).toEqual([
      expect.objectContaining({
        code: 'waiver_missing',
        severity: 'blocking',
        requiredAction: 'accept_waiver',
      }),
    ]);

    // a recorded override for this offering turns the block into a warning
    const overridden = await child(t, [parent]);
    const override = await t.http
      .post('/v1/waiver-overrides')
      .set(manager.header)
      .set('Idempotency-Key', key())
      .send({
        personId: overridden,
        policyKey,
        activity: { type: 'offering', id: setup.offeringId },
        reason: 'Signed on paper, to be entered tomorrow',
      });
    expect(override.status, JSON.stringify(override.body)).toBe(201);
    const allowed = await apply(setup, overridden);
    expect(allowed.eligibility.eligible).toBe(true);
    expect(waiverReasons(allowed)).toEqual([
      expect.objectContaining({ code: 'waiver_missing', severity: 'warning' }),
    ]);
    expect(waiverReasons(allowed)[0]?.message).toContain('staff recorded an override');

    // the guardian accepts for the third child: current, so nothing is shown
    const accepted = await child(t, [parent]);
    const acceptance = await t.http
      .post('/v1/waiver-acceptances')
      .set(parent.header)
      .set('Idempotency-Key', key())
      .send({ subjectPersonId: accepted, policyKey });
    expect(acceptance.status, JSON.stringify(acceptance.body)).toBe(201);
    expect(acceptance.body.policyVersionId).toBe(version);
    const current = await apply(setup, accepted);
    expect(current.eligibility.eligible).toBe(true);
    expect(waiverReasons(current)).toEqual([]);
  });

  it('SPK-REG-002, SPK-REG-009: an open basket the desk is reading shows a form and a waiver as soon as the parent signs them, and the places can be held', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'block' });
    const setup = await offeringRequiring(policyKey);
    const desk = await staff(t, ['front_desk']);
    const kid = await child(t, [parent]);
    const basket = await basketWith(
      t,
      parent,
      [{ participantPersonId: kid, offeringId: setup.offeringId }],
      { header: desk.header },
    );
    const read = async () => {
      const res = await t.http.get(`/v1/baskets/${basket.id}`).set(desk.header);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const line = res.body.lines[0] as {
        eligibility: { eligible: boolean; evaluatedAt: string; reasons: Reason[] };
      };
      return { revision: res.body.revision as number, ...line.eligibility };
    };
    const before = await read();
    expect(before.eligible).toBe(false);
    expect(before.reasons.map((r) => r.code).sort()).toEqual([
      'acknowledgment_missing',
      'waiver_missing',
    ]);

    // The parent signs both in the app while the desk has the basket open.
    await acknowledge(t, setup, kid, parent.personId);
    const accepted = await t.http
      .post('/v1/waiver-acceptances')
      .set(parent.header)
      .set('Idempotency-Key', key())
      .send({ subjectPersonId: kid, policyKey });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);

    const after = await read();
    expect(after).toMatchObject({ eligible: true, reasons: [] });
    // Reading changes nothing: the same revision, and the stored result is the one of the add.
    expect(after.revision).toBe(before.revision);
    const stored = await t.db
      .selectFrom('basket_lines')
      .select('eligibility_result')
      .where('basket_id', '=', basket.id)
      .executeTakeFirstOrThrow();
    expect((stored.eligibility_result as { eligible?: boolean }).eligible).toBe(false);

    const held = await post(t, `/v1/baskets/${basket.id}/hold`, desk.header, {
      expectedRevision: after.revision,
    });
    expect(held.status, JSON.stringify(held.body)).toBeLessThan(300);
    expect(held.body.status).toBe('held');
  });

  const waiting = async (setup: OfferingSetup, participant: string) => {
    const res = await t.http
      .get(`/v1/applications?offeringId=${setup.offeringId}&participantPersonId=${participant}`)
      .set(manager.header);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.items as Array<{ id: string; status: string; revision: number }>;
  };
  const accept = async (subjectPersonId: string, policyKey: string) => {
    const res = await t.http
      .post('/v1/waiver-acceptances')
      .set(parent.header)
      .set('Idempotency-Key', key())
      .send({ subjectPersonId, policyKey });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };

  it('SPK-REG-002, SPK-REG-011: a waiver signed while registering leaves staff nothing to decide, and the held place waits for payment, not for an approval', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'block' });
    const setup = await offeringRequiring(policyKey);
    const kid = await child(t, [parent]);
    const basket = await basketWith(t, parent, [
      { participantPersonId: kid, offeringId: setup.offeringId },
    ]);
    expect((await waiting(setup, kid)).map((a) => a.status)).toEqual(['submitted']);
    await acknowledge(t, setup, kid, parent.personId);
    await accept(kid, policyKey);
    // Held at once, before the follow-up of the signature ran.
    const held = await post(t, `/v1/baskets/${basket.id}/hold`, parent.header);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    const enrollment = await t.http
      .get(`/v1/enrollments/${held.body.lines[0].enrollmentId as string}`)
      .set(parent.header);
    expect(enrollment.body).toMatchObject({ status: 'pending', pendingReason: 'payment' });
    const [settled] = await waiting(setup, kid);
    expect(settled).toMatchObject({ status: 'accepted' });
    // The follow-up finds nothing more to do.
    await drain(t);
    expect((await waiting(setup, kid)).map((a) => [a.status, a.revision])).toEqual([
      ['accepted', settled!.revision],
    ]);
  });

  it("SPK-REG-011, SPK-REG-007: an application that waited for a waiver leaves the staff's list when the family signs; anything else still in the way keeps it there", async () => {
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'block' });
    const setup = await offeringRequiring(policyKey);
    const kid = await child(t, [parent]);
    const tooOld = await child(t, [parent], { dateOfBirth: '2005-01-01' });
    expect((await apply(setup, kid)).status).toBe('submitted');
    expect((await apply(setup, tooOld)).status).toBe('submitted');
    await accept(kid, policyKey);
    await accept(tooOld, policyKey);
    await drain(t);
    expect((await waiting(setup, kid)).map((a) => a.status)).toEqual(['accepted']);
    expect((await waiting(setup, tooOld)).map((a) => a.status)).toEqual(['submitted']);
  });

  it('SPK-REG-007, SPK-REG-011: where staff approve registrations, signing the waiver leads to their decision and never replaces it, whether the place is held first or the follow-up runs first', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'block' });
    const setups = [await offeringRequiring(policyKey), await offeringRequiring(policyKey)];
    await createPolicyVersionFixture(t, {
      kind: 'approval',
      key: 'registration',
      content: { offeringIds: setups.map((setup) => setup.offeringId) },
    });
    for (const [index, setup] of setups.entries()) {
      const kid = await child(t, [parent]);
      await acknowledge(t, setup, kid, parent.personId);
      const basket = await basketWith(t, parent, [
        { participantPersonId: kid, offeringId: setup.offeringId },
      ]);
      expect((await waiting(setup, kid)).map((a) => a.status)).toEqual(['submitted']);
      await accept(kid, policyKey);
      if (index === 1) await drain(t);
      const held = await post(t, `/v1/baskets/${basket.id}/hold`, parent.header);
      expect(held.status, JSON.stringify(held.body)).toBe(200);
      await drain(t);
      expect((await waiting(setup, kid)).map((a) => a.status)).toEqual(['awaiting_review']);
      const enrollment = await t.http
        .get(`/v1/enrollments/${held.body.lines[0].enrollmentId as string}`)
        .set(parent.header);
      expect(enrollment.body).toMatchObject({ status: 'pending', pendingReason: 'approval' });
      const completed = await post(t, `/v1/baskets/${basket.id}/complete`, parent.header);
      expect(completed.body.details?.code, JSON.stringify(completed.body)).toBe('APPROVAL_PENDING');
    }
  });

  it('SPK-REG-011, SPK-IAM-003: an adult who may register but not sign for the child cannot accept the waiver or hold the place; once a parent signs, the same cart is held', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'block' });
    const setup = await offeringRequiring(policyKey);
    const grandparent = await adult(t);
    const kid = await child(t, [parent]);
    await createRelationshipFixture(t, {
      actorPersonId: grandparent.personId,
      subjectPersonId: kid,
      permissions: ['view', 'register', 'pay'],
    });
    await acknowledge(t, setup, kid, parent.personId);
    const basket = await basketWith(t, grandparent, [
      { participantPersonId: kid, offeringId: setup.offeringId },
    ]);
    const refused = await t.http
      .post('/v1/waiver-acceptances')
      .set(grandparent.header)
      .set('Idempotency-Key', key())
      .send({ subjectPersonId: kid, policyKey });
    expect([403, 404], JSON.stringify(refused.body)).toContain(refused.status);
    const early = await post(t, `/v1/baskets/${basket.id}/hold`, grandparent.header);
    expect(early.status, JSON.stringify(early.body)).toBe(422);
    expect(early.body.code).toBe('ELIGIBILITY_FAILED');
    await accept(kid, policyKey);
    const held = await post(t, `/v1/baskets/${basket.id}/hold`, grandparent.header);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    expect((await waiting(setup, kid)).map((a) => a.status)).toEqual(['accepted']);
  });

  it('SPK-REG-009, SPK-REG-006: a held basket stops naming the form and the waiver once the parent signs them, and nothing else about the held places changes', async () => {
    // Rules that warn let the places be held first: the family signs before paying at the desk.
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'warn' });
    const setup = await offeringRequiring(policyKey);
    const desk = await staff(t, ['front_desk']);
    const kid = await child(t, [parent]);
    const other = await child(t, [parent]);
    const basket = await basketWith(
      t,
      parent,
      [kid, other].map((id) => ({ participantPersonId: id, offeringId: setup.offeringId })),
      { header: desk.header },
    );
    await acknowledge(t, setup, kid, parent.personId);
    await acknowledge(t, setup, other, parent.personId);
    const held = await post(t, `/v1/baskets/${basket.id}/hold`, desk.header, {
      expectedRevision: basket.revision,
    });
    expect(held.status, JSON.stringify(held.body)).toBeLessThan(300);
    expect(held.body.status).toBe('held');
    const read = async () => {
      const res = await t.http.get(`/v1/baskets/${basket.id}`).set(desk.header);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const lines = res.body.lines as Array<{
        participantPersonId: string;
        eligibility: {
          eligible: boolean;
          reasons: Reason[];
          alternatives: Array<{ kind: string }>;
        };
      }>;
      return {
        revision: res.body.revision as number,
        of: (id: string) => lines.find((l) => l.participantPersonId === id)!.eligibility,
      };
    };
    const before = await read();
    for (const id of [kid, other]) {
      expect(before.of(id).reasons.map((r) => r.code)).toEqual(['waiver_missing']);
    }

    const accepted = await t.http
      .post('/v1/waiver-acceptances')
      .set(parent.header)
      .set('Idempotency-Key', key())
      .send({ subjectPersonId: kid, policyKey });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(201);
    // Registration closes meanwhile: a place already held is not affected and does not say so.
    await t.db
      .updateTable('offerings')
      .set({ publication_state: 'closed' })
      .where('id', '=', setup.offeringId)
      .execute();

    const after = await read();
    expect(after.revision).toBe(before.revision);
    expect(after.of(kid)).toMatchObject({ eligible: true, reasons: [], alternatives: [] });
    // The other child's waiver is still not signed: the desk keeps seeing it.
    expect(after.of(other)).toEqual(before.of(other));
  });

  it('SPK-REG-011: registration shows a lapsed waiver under both renewal rules (a new version that requires re-acceptance; periodic renewal)', async () => {
    // rule 1: the version in force requires re-acceptance
    const newVersionKey = waiverKey();
    const v1 = await waiver(newVersionKey);
    const first = await child(t, [parent]);
    await createAcknowledgmentFixture(t, {
      subjectPersonId: first,
      policyVersionId: v1,
      signedByPersonId: parent.personId,
      signedAt: new Date('2026-06-01T00:00:00Z'),
    });
    const setupA = await offeringRequiring(newVersionKey);
    expect(waiverReasons(await apply(setupA, first))).toEqual([]);
    const v2 = await waiver(
      newVersionKey,
      { reacceptOnNewVersion: true, enforcement: 'block' },
      { version: 2, effectiveFrom: new Date('2026-10-01T00:00:00Z') },
    );
    const second = await child(t, [parent]);
    await createAcknowledgmentFixture(t, {
      subjectPersonId: second,
      policyVersionId: v1,
      signedByPersonId: parent.personId,
      signedAt: new Date('2026-06-01T00:00:00Z'),
    });
    const lapsedByVersion = await apply(setupA, second);
    expect(lapsedByVersion.eligibility.eligible).toBe(false);
    expect(waiverReasons(lapsedByVersion)).toEqual([
      expect.objectContaining({
        code: 'waiver_lapsed',
        severity: 'blocking',
        source: { type: 'waiver', id: v2 },
      }),
    ]);

    // rule 2: periodic renewal; a paper acceptance counts from the date on the paper
    const renewalKey = waiverKey();
    const renewal = await waiver(renewalKey, { renewEveryMonths: 6 });
    const setupB = await offeringRequiring(renewalKey);
    const desk = await staff(t, ['front_desk']);
    const lapsedKid = await child(t, [parent]);
    await createAcknowledgmentFixture(t, {
      subjectPersonId: lapsedKid,
      policyVersionId: renewal,
      signedByPersonId: parent.personId,
      recordedByKind: 'staff',
      recordedByPersonId: desk.personId,
      method: 'paper',
      paperDatedOn: '2026-04-30',
    });
    const lapsedByTime = await apply(setupB, lapsedKid);
    expect(lapsedByTime.eligibility.eligible).toBe(true);
    expect(waiverReasons(lapsedByTime)).toEqual([
      expect.objectContaining({ code: 'waiver_lapsed', severity: 'warning' }),
    ]);
    expect(waiverReasons(lapsedByTime)[0]?.message).toContain('has lapsed');
    const currentKid = await child(t, [parent]);
    await createAcknowledgmentFixture(t, {
      subjectPersonId: currentKid,
      policyVersionId: renewal,
      signedByPersonId: parent.personId,
      recordedByKind: 'staff',
      recordedByPersonId: desk.personId,
      method: 'paper',
      paperDatedOn: '2026-06-30',
    });
    expect(waiverReasons(await apply(setupB, currentKid))).toEqual([]);
  });

  it('SPK-REG-011: roster readiness counts rostered participants whose waiver is missing or lapsed, as a warning or a block by the approved rule, and reports nothing for a current one', async () => {
    // Findings come in key order (`WaiversService.requiredKeys`), so the two keys are named to
    // sort the same way every run: the rule that warns first, the rule that blocks second.
    const warnKey = `a-${waiverKey()}`;
    const blockKey = `b-${waiverKey()}`;
    const warnVersion = await waiver(warnKey, { renewEveryMonths: 6 });
    const blockVersion = await waiver(blockKey, { enforcement: 'block' });
    const setup = await offering(t);
    await requireWaiverFixture(t, { offeringId: setup.offeringId, policyKey: warnKey });
    await requireWaiverFixture(t, { offeringId: setup.offeringId, policyKey: blockKey });
    const [current, lapsed, missing] = await Promise.all(
      [1, 2, 3].map(() => createPersonFixture(t, { kind: 'adult' })),
    );
    if (!current || !lapsed || !missing) throw new Error('fixture people were not created');
    for (const person of [current, lapsed, missing]) {
      // every rostered player acknowledged the offering's ordinary form
      await createAcknowledgmentFixture(t, {
        subjectPersonId: person,
        policyVersionId: setup.formPolicyVersionId,
        signedByPersonId: person,
      });
    }
    for (const version of [warnVersion, blockVersion]) {
      await createAcknowledgmentFixture(t, {
        subjectPersonId: current,
        policyVersionId: version,
        signedByPersonId: current,
      });
    }
    await createAcknowledgmentFixture(t, {
      subjectPersonId: lapsed,
      policyVersionId: warnVersion,
      signedByPersonId: lapsed,
      signedAt: new Date('2026-03-01T00:00:00Z'),
    });
    await createAcknowledgmentFixture(t, {
      subjectPersonId: lapsed,
      policyVersionId: blockVersion,
      signedByPersonId: lapsed,
    });
    const context = {
      fixtureId: newId(),
      seasonId: newId(),
      teamEntryIds: [],
      personIds: [current, lapsed, missing],
      at: t.clock.now(),
      registrationOfferingRef: setup.offeringId,
    };
    const findings = await forms.requiredForms(t.organizationId, context);
    expect(
      findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
    ).toEqual([
      {
        code: 'waiver_missing',
        severity: 'warning',
        message: '1 rostered participant(s) have not accepted "Liability waiver".',
      },
      {
        code: 'waiver_lapsed',
        severity: 'warning',
        message: 'The acceptance of "Liability waiver" has lapsed for 1 rostered participant(s).',
      },
      {
        code: 'waiver_missing',
        severity: 'blocking',
        message: '1 rostered participant(s) have not accepted "Liability waiver".',
      },
    ]);
    expect(findings.every((f) => f.status === 'unsatisfied')).toBe(true);
    // a roster on which every waiver is current reports nothing
    expect(
      await forms.requiredForms(t.organizationId, { ...context, personIds: [current] }),
    ).toEqual([]);
  });

  it("SPK-REG-011 / SPK-CAP-002: linking the season's registration offering later makes games count missing waivers, and the captain sees yes or no per player", async () => {
    const policyKey = waiverKey();
    const version = await waiver(policyKey);
    const setup = await offeringRequiring(policyKey);
    const captain = await adult(t);
    const player = await adult(t);
    const otherCaptain = await adult(t);
    const { seasonId } = await createSeasonFixture(t);
    const team = await createTeamEntryFixture(t, { seasonId, captainPersonId: captain.personId });
    await createTeamEntryFixture(t, { seasonId, captainPersonId: otherCaptain.personId });
    for (const personId of [captain.personId, player.personId]) {
      await addRosterMemberFixture(t, { teamEntryId: team.teamEntryId, personId });
    }
    await createAcknowledgmentFixture(t, {
      subjectPersonId: captain.personId,
      policyVersionId: version,
      signedByPersonId: captain.personId,
    });
    const signed = async (reader: Actor) => {
      const res = await t.http.get(`/v1/team-entries/${team.teamEntryId}`).set(reader.header);
      if (res.status !== 200) return res.status;
      const roster = res.body.roster as Array<{ personId: string; waiversSigned: boolean | null }>;
      return Object.fromEntries(roster.map((m) => [m.personId, m.waiversSigned]));
    };
    // no registration offering on the season: nothing is required, and nobody reads as signed
    expect(await signed(captain)).toEqual({ [captain.personId]: null, [player.personId]: null });

    const league = await staff(t, ['league_manager']);
    const season = await t.http.get(`/v1/seasons/${seasonId}`).set(league.header).expect(200);
    await t.http
      .patch(`/v1/seasons/${seasonId}`)
      .set(league.header)
      .set('Idempotency-Key', key())
      .send({ expectedRevision: season.body.revision, registrationOfferingRef: setup.offeringId })
      .expect(200);

    expect(await signed(captain)).toEqual({ [captain.personId]: true, [player.personId]: false });
    // a teammate does not learn who has signed; another team's captain sees nothing at all
    expect(await signed(player)).toEqual({ [captain.personId]: null, [player.personId]: null });
    expect(await signed(otherCaptain)).toBe(404);
    const findings = await forms.requiredForms(t.organizationId, {
      fixtureId: newId(),
      seasonId,
      teamEntryIds: [team.teamEntryId],
      personIds: [captain.personId, player.personId],
      at: t.clock.now(),
      registrationOfferingRef: setup.offeringId,
    });
    expect(findings.filter((f) => f.code === 'waiver_missing').map((f) => f.message)).toEqual([
      '1 rostered participant(s) have not accepted "Liability waiver".',
    ]);
  });

  it('SPK-REG-011 with liability waivers turned off: registration and roster readiness evaluate and show nothing new', async () => {
    const policyKey = waiverKey();
    await waiver(policyKey, { enforcement: 'block' });
    const setup = await offeringRequiring(policyKey);
    const kid = await child(t, [parent]);
    const player = await createPersonFixture(t, { kind: 'adult' });
    await createAcknowledgmentFixture(t, {
      subjectPersonId: player,
      policyVersionId: setup.formPolicyVersionId,
      signedByPersonId: player,
    });
    await t.disableCapability('liability_waivers');
    try {
      const body = await apply(setup, kid);
      expect(body.status).toBe('accepted');
      expect(body.eligibility.eligible).toBe(true);
      // today's behaviour, unchanged: the outstanding form is the only reason, as a warning
      expect(body.eligibility.reasons).toEqual([
        expect.objectContaining({
          code: 'acknowledgment_missing',
          severity: 'warning',
          source: { type: 'policy_version', id: setup.formPolicyVersionId },
        }),
      ]);
      expect(
        await forms.requiredForms(t.organizationId, {
          fixtureId: newId(),
          seasonId: newId(),
          teamEntryIds: [],
          personIds: [player],
          at: t.clock.now(),
          registrationOfferingRef: setup.offeringId,
        }),
      ).toEqual([]);
    } finally {
      await t.enableCapability('liability_waivers');
    }
    // with the capability back on the same registration is blocked
    const again = await apply(setup, await child(t, [parent]));
    expect(again.eligibility.eligible).toBe(false);
  });
});
