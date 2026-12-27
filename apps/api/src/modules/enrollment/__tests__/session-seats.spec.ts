import { systemPrincipal } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { createOfferingSessionFixture } from '../../catalog';
import { EnrollmentsService } from '../services/enrollments.service';
import { createEnrollmentFixture } from '../testing/enrollment-fixtures';
import {
  acknowledge,
  adult,
  basketWith,
  child,
  drain,
  enrollmentTestApp,
  offering,
  post,
  staff,
  type Actor,
  type OfferingSetup,
} from './support';

const DAY = 86_400_000;

describe('the seats of a class session, shared by everybody who comes that day (SPK-REG-008, SPK-YOUTH-004, §4.7 invariant 3)', () => {
  let t: TestApp;
  let parent: Actor;
  let manager: Actor;
  let frontDesk: Actor;

  beforeAll(async () => {
    t = await enrollmentTestApp();
    parent = await adult(t);
    manager = await staff(t, ['program_manager']);
    frontDesk = await staff(t, ['front_desk']);
  });
  afterAll(async () => {
    await t.close();
  });

  const classOf = (limit: number, extra: Parameters<typeof offering>[1] = {}) =>
    offering(t, { capacityUnits: [{ unit: 'seats', limit }], ...extra });
  const sessionOf = (setup: OfferingSetup, start: string) =>
    createOfferingSessionFixture(t, {
      offeringId: setup.offeringId,
      scheduledStart: new Date(start),
      scheduledEnd: new Date(new Date(start).getTime() + 3_600_000),
    });
  const register = async (setup: OfferingSetup) => {
    const kid = await child(t, [parent]);
    const id = await createEnrollmentFixture(t, {
      offeringId: setup.offeringId,
      participantPersonId: kid,
      status: 'confirmed',
    });
    return { kid, id };
  };
  /** A makeup for the class, held by a child who is not in it. */
  const visitorOf = async (setup: OfferingSetup, who?: string) => {
    const kid = who ?? (await child(t, [parent]));
    await acknowledge(t, setup, kid, parent.personId);
    const issued = await post(t, '/v1/makeup-entitlements', frontDesk.header, {
      participantPersonId: kid,
      originKind: 'manual',
      eligibleOfferingIds: [setup.offeringId],
      expiresAt: new Date(t.clock.now().getTime() + 30 * DAY).toISOString(),
      redemptionLimit: 1,
      reason: 'Class called off',
    });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    return issued.body.id as string;
  };
  const redeem = (makeupId: string, setup: OfferingSetup, sessionId: string) =>
    post(t, `/v1/makeup-entitlements/${makeupId}/redeem`, parent.header, {
      offeringId: setup.offeringId,
      sessionId,
    });
  const setLimit = async (setup: OfferingSetup, limit: number) => {
    const { revision } = await t.db
      .selectFrom('offerings')
      .select('revision')
      .where('id', '=', setup.offeringId)
      .executeTakeFirstOrThrow();
    const edited = await t.http
      .patch(`/v1/offerings/${setup.offeringId}`)
      .set(manager.header)
      .set('Idempotency-Key', `k-${setup.offeringId}-${limit}`)
      .send({
        capacityUnits: [{ unit: 'seats', limit }],
        reason: 'Demand changed',
        expectedRevision: revision,
      });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    await drain(t);
  };
  const pool = (sessionId: string) =>
    t.db
      .selectFrom('capacity_pools')
      .select(['capacity', 'committed', 'held'])
      .where('scope_id', '=', sessionId)
      .where('constraint_kind', '=', 'commercial')
      .executeTakeFirst();
  const alerts = async (setup: OfferingSetup) =>
    (
      await t.db
        .selectFrom('operational_exceptions')
        .select(['title', 'details', 'category', 'status'])
        .where('category', '=', 'enrollment.capacity_below_commitments')
        .execute()
    ).filter((e) => (e.details as { offeringId?: string }).offeringId === setup.offeringId);

  it('SPK-REG-008, SPK-YOUTH-004: a class made larger has room for a makeup on a day that was booked before', async () => {
    const setup = await classOf(2);
    const day = await sessionOf(setup, '2026-11-24T23:00:00Z');
    await register(setup);
    expect((await redeem(await visitorOf(setup), setup, day)).status).toBe(201);
    await setLimit(setup, 5);
    await register(setup);
    await register(setup);
    const fifth = await redeem(await visitorOf(setup), setup, day);
    expect(fifth.status, JSON.stringify(fifth.body)).toBe(201);
    expect(await pool(day)).toEqual({ capacity: 5, committed: 5, held: 0 });
    expect((await redeem(await visitorOf(setup), setup, day)).body.code).toBe(
      'CAPACITY_UNAVAILABLE',
    );
    expect(await alerts(setup)).toEqual([]);
  });

  it('SPK-REG-008, §4.7: a class made smaller seats no more makeups than it still has places for, and staff hear of a day that is over already', async () => {
    const setup = await classOf(4);
    const day = await sessionOf(setup, '2026-11-24T23:00:00Z');
    const crowded = await sessionOf(setup, '2026-11-25T23:00:00Z');
    await register(setup);
    expect((await redeem(await visitorOf(setup), setup, day)).status).toBe(201);
    for (let i = 0; i < 2; i += 1) {
      expect((await redeem(await visitorOf(setup), setup, crowded)).status).toBe(201);
    }
    await setLimit(setup, 2);
    const third = await redeem(await visitorOf(setup), setup, day);
    expect(third.status, JSON.stringify(third.body)).toBe(409);
    expect(third.body.code).toBe('CAPACITY_UNAVAILABLE');
    expect(await pool(day)).toEqual({ capacity: 2, committed: 2, held: 0 });
    expect((await alerts(setup)).map((a) => a.details)).toEqual([
      expect.objectContaining({ sessionId: crowded, requestedLimit: 2, committed: 3 }),
    ]);
  });

  it('SPK-YOUTH-002: with one coach fewer a session seats as many as the class does, and seats staff set for one day stay', async () => {
    const setup = await offering(t, {
      capacityUnits: [{ unit: 'seats', limit: 4, staffingRatio: { participantsPerStaff: 2 } }],
    });
    const day = await sessionOf(setup, '2026-11-24T23:00:00Z');
    const apart = await sessionOf(setup, '2026-11-25T23:00:00Z');
    const later = await sessionOf(setup, '2026-11-26T23:00:00Z');
    const synced = await post(
      t,
      `/v1/offerings/${setup.offeringId}/capacity-pools/sync`,
      manager.header,
      {},
    );
    expect(synced.status, JSON.stringify(synced.body)).toBe(200);
    await register(setup);
    const booked = [
      await redeem(await visitorOf(setup), setup, day),
      await redeem(await visitorOf(setup), setup, apart),
    ];
    expect(booked.map((b) => b.status)).toEqual([201, 201]);
    const staffing = (where: string) =>
      t.db
        .selectFrom('capacity_pools')
        .select(['id', 'revision', 'capacity', 'staff_count'])
        .where('scope_id', '=', where)
        .where('constraint_kind', '=', 'staffing')
        .executeTakeFirstOrThrow();
    const adjust = async (where: string, staffCount: number) => {
      const row = await staffing(where);
      const res = await post(t, `/v1/capacity-pools/${row.id}/adjust`, manager.header, {
        staffCount,
        reason: 'Coaches that day',
        expectedRevision: row.revision,
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    await adjust(apart, 3);
    await adjust(setup.offeringId, 1);
    expect(await staffing(day)).toMatchObject({ capacity: 2, staff_count: 1 });
    expect(await staffing(apart)).toMatchObject({ capacity: 6, staff_count: 3 });
    // The same on a day nobody had booked yet.
    expect((await redeem(await visitorOf(setup), setup, later)).status).toBe(201);
    for (const full of [day, later]) {
      const refused = await redeem(await visitorOf(setup), setup, full);
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.details).toMatchObject({ constraintKind: 'staffing' });
    }
    expect((await redeem(await visitorOf(setup), setup, apart)).status).toBe(201);
  });

  it('SPK-REG-008, SPK-YOUTH-004: the last place of a class sold after a makeup was booked is told to program staff', async () => {
    const setup = await classOf(2);
    const day = await sessionOf(setup, '2026-11-24T23:00:00Z');
    const quiet = await sessionOf(setup, '2026-11-25T23:00:00Z');
    await register(setup);
    expect((await redeem(await visitorOf(setup), setup, day)).status).toBe(201);
    const kid = await child(t, [parent]);
    await acknowledge(t, setup, kid, parent.personId);
    const basket = await basketWith(t, parent, [
      { participantPersonId: kid, offeringId: setup.offeringId },
    ]);
    const held = await post(t, `/v1/baskets/${basket.id}/hold`, parent.header);
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    await t.app.get(UnitOfWork).run(({ trx }) =>
      t.app
        .get(EnrollmentsService)
        .confirmInTrx(trx, t.organizationId, held.body.lines[0].enrollmentId, {
          actor: systemPrincipal(t.organizationId, 'test'),
        }),
    );
    await drain(t);
    expect((await alerts(setup)).map((a) => [a.title, a.details])).toEqual([
      [
        expect.stringMatching(
          /^Offering .+ on Tuesday, November 24 at 3:00 PM PST has 3 participants for 2 places$/,
        ),
        expect.objectContaining({ sessionId: day }),
      ],
    ]);
    expect((await redeem(await visitorOf(setup), setup, quiet)).body.code).toBe(
      'CAPACITY_UNAVAILABLE',
    );
  });

  it('SPK-REG-008: a child who booked one day and then registers for the class takes one seat that day, not two', async () => {
    const setup = await classOf(3);
    const day = await sessionOf(setup, '2026-11-24T23:00:00Z');
    const kid = await child(t, [parent]);
    const booking = await redeem(await visitorOf(setup, kid), setup, day);
    expect(booking.status, JSON.stringify(booking.body)).toBe(201);
    await createEnrollmentFixture(t, {
      offeringId: setup.offeringId,
      participantPersonId: kid,
      status: 'confirmed',
    });
    await register(setup);
    expect((await redeem(await visitorOf(setup), setup, day)).status).toBe(201);
    expect(await pool(day)).toEqual({ capacity: 3, committed: 3, held: 0 });
    // The booking given up, the child still comes as one of the class: the seat is not free.
    const canceled = await post(
      t,
      `/v1/session-bookings/${booking.body.id as string}/cancel`,
      parent.header,
      { expectedRevision: booking.body.revision, reason: 'In the class now' },
    );
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    expect((await redeem(await visitorOf(setup), setup, day)).body.code).toBe(
      'CAPACITY_UNAVAILABLE',
    );
  });

  it('SPK-REG-008, SPK-AT-005, §4.7: families who take the last seats of a day at the same moment get exactly those, and every makeup refused is kept', async () => {
    const setup = await classOf(4);
    const day = await sessionOf(setup, '2026-11-24T23:00:00Z');
    await register(setup);
    await register(setup);
    const makeups: string[] = [];
    for (let i = 0; i < 6; i += 1) makeups.push(await visitorOf(setup));
    const results = await Promise.all(makeups.map((id) => redeem(id, setup, day)));
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 409, 409, 409, 409]);
    expect(await pool(day)).toEqual({ capacity: 4, committed: 4, held: 0 });
    const left = await t.db
      .selectFrom('makeup_entitlements')
      .select('status')
      .where('id', 'in', makeups)
      .execute();
    expect(left.map((m) => m.status).sort()).toEqual([
      ...Array<string>(4).fill('active'),
      ...Array<string>(2).fill('exhausted'),
    ]);
  });
});
