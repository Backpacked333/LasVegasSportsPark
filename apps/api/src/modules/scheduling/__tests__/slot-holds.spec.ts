import { DomainError, newId, type Principal, type SlotHold } from '@sportspark/contracts';
import { tstzrange } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../../../kernel';
import { createTestApp, staffPrincipal, type TestApp } from '../../../testing';
import { createPersonFixture } from '../../identity/testing/identity-fixtures';
import { EventsService } from '../services/events.service';
import { EXPIRE_SLOT_HOLDS_JOB, SlotHoldsService } from '../services/slot-holds.service';
import { SchedulingModule } from '../scheduling.module';
import { at, seedPitchWithHalves, type PitchFixture } from '../testing/scheduling-fixtures';

/**
 * SPK-SCHED-011 (proposed amendment PA-18, DEC-120; staff S 2b "Hold", S 5a): slot holds kept by
 * the server. The physical guarantee is the exclusion constraint of migration 0300, which a hold's
 * rows share with every reservation (migration 0310).
 */
describe('slot holds kept by the server (SPK-SCHED-011, PA-18)', () => {
  let t: TestApp;
  let holds: SlotHoldsService;
  let events: EventsService;
  let pitch: PitchFixture;
  let desk: Principal;
  let colleague: Principal;
  let manager: Principal;
  let coach: Principal;
  let deskAuth: { Authorization: string };
  let colleagueAuth: { Authorization: string };

  const staff = async (roles: Parameters<typeof staffPrincipal>[1]): Promise<Principal> =>
    staffPrincipal(t.organizationId, roles, {
      personId: await createPersonFixture(t, { kind: 'adult' }),
    });

  beforeAll(async () => {
    t = await createTestApp({
      imports: [SchedulingModule],
      clockStart: '2026-10-19T12:00:00Z',
      capabilities: ['slot_holds'],
    });
    holds = t.app.get(SlotHoldsService);
    events = t.app.get(EventsService);
    pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Field 2',
    });
    desk = await staff(['front_desk']);
    colleague = await staff(['front_desk']);
    manager = await staff(['general_manager']);
    coach = await staff(['coach']);
    deskAuth = await t.authHeader(desk);
    colleagueAuth = await t.authHeader(colleague);
  });
  afterAll(async () => {
    await t?.close();
  });

  const key = () => `key-${newId()}`;
  const post = (auth: { Authorization: string }, path: string, body: object) =>
    t.http.post(path).set(auth).set('Idempotency-Key', key()).send(body);
  const slot = (day: string, from: string, to: string, resourceId = pitch.pitchId) => ({
    facilityId: t.facilityId,
    resourceId,
    start: at(day, from),
    end: at(day, to),
    purpose: 'Chen party',
  });
  const codeOf = (p: Promise<unknown>) =>
    p.then(
      () => 'OK',
      (error: unknown) => (DomainError.is(error) ? error.code : `RAW:${String(error)}`),
    );
  const detailsOf = async (p: Promise<unknown>): Promise<Record<string, unknown>> => {
    try {
      await p;
    } catch (error) {
      if (DomainError.is(error)) return (error.details ?? {}) as Record<string, unknown>;
      throw error;
    }
    throw new Error('expected a refusal');
  };
  const book = (principal: Principal, resourceId: string, day: string, from: string, to: string) =>
    events.createEvent(principal, {
      facilityId: t.facilityId,
      kind: 'game',
      title: 'Game',
      scheduledStart: at(day, from),
      scheduledEnd: at(day, to),
      resourceIds: [resourceId],
      sourceType: 'fixture',
      sourceId: newId(),
    });
  const scheduler = () => staffPrincipal(t.organizationId, ['scheduler']);
  const activeUnits = async (holdId: string) =>
    (
      await t.db
        .selectFrom('reservation_units')
        .select('id')
        .where('slot_hold_id', '=', holdId)
        .where('status', '=', 'active')
        .execute()
    ).length;

  it('SPK-SCHED-011: Hold places a record with a server-owned expiry from the policy; every staff user reads it on the schedule', async () => {
    const res = await post(deskAuth, '/v1/slot-holds', slot('2026-10-24', '09:00', '10:30'));
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const hold = res.body as SlotHold;
    expect(hold).toMatchObject({
      resourceId: pitch.pitchId,
      purpose: 'Chen party',
      status: 'active',
      mine: true,
      heldByPersonId: desk.personId,
      extensions: 0,
      extensionsRemaining: 1,
      warnSeconds: 120,
      placedAt: '2026-10-19T12:00:00.000Z',
      // the proposed default: 15 minutes (DEC-120), a policy value, not a client constant
      expiresAt: '2026-10-19T12:15:00.000Z',
    });
    // a whole pitch held: both halves' units
    expect(await activeUnits(hold.id)).toBe(2);

    const list = await t.http
      .get('/v1/slot-holds')
      .query({
        facilityId: t.facilityId,
        start: at('2026-10-24', '00:00'),
        end: at('2026-10-25', '00:00'),
      })
      .set(await t.authHeader(coach));
    expect(list.status, JSON.stringify(list.body)).toBe(200);
    expect(list.body.policy).toEqual({
      minutes: 15,
      extensionMinutes: 15,
      maxExtensions: 1,
      warnSeconds: 120,
    });
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({ id: hold.id, mine: false, purpose: 'Chen party' });

    // a coach reads the schedule but does not hold slots
    expect(
      (
        await post(
          await t.authHeader(coach),
          '/v1/slot-holds',
          slot('2026-10-26', '09:00', '10:00'),
        )
      ).status,
    ).toBe(403);
    await holds.release(desk, hold.id, {}, null);
  });

  it('SPK-SCHED-011: a hold is refused when it overlaps an event, a booking on a shared half, a closure or another live hold; the refusal names what is in the way', async () => {
    const game = await book(scheduler(), pitch.northHalfId, '2026-10-27', '10:00', '11:00');
    // the whole pitch shares the north half's unit
    const overEvent = await detailsOf(
      holds.place(desk, slot('2026-10-27', '10:30', '11:30'), null),
    );
    expect(overEvent['conflictingEventIds']).toEqual([game.id]);

    const first = await holds.place(desk, slot('2026-10-27', '13:00', '14:00'), null);
    const overHold = await detailsOf(
      holds.place(colleague, slot('2026-10-27', '13:30', '14:30', pitch.southHalfId), null),
    );
    expect((overHold['conflicts'] as Array<Record<string, unknown>>)[0]).toMatchObject({
      code: 'slot_hold',
      slotHoldIds: [first.id],
    });
    // the other way round: nobody books the held range, on the pitch or on a half of it
    expect(await codeOf(book(scheduler(), pitch.southHalfId, '2026-10-27', '13:00', '14:00'))).toBe(
      'RESOURCE_CONFLICT',
    );
    // back to back is not an overlap
    expect(await codeOf(holds.place(colleague, slot('2026-10-27', '14:00', '15:00'), null))).toBe(
      'OK',
    );

    await t.db
      .insertInto('closures')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        facility_id: t.facilityId,
        resource_id: pitch.pitchId,
        during: tstzrange(at('2026-10-28', '08:00'), at('2026-10-28', '12:00')),
        reason: 'Turf repair',
        source: 'maintenance',
        status: 'active',
        created_by: JSON.stringify({ kind: 'system' }),
        impact: null,
        resolution: null,
        applied_at: new Date('2026-10-19T12:00:00Z'),
        lifted_at: null,
      })
      .execute();
    const overClosure = await detailsOf(
      holds.place(desk, slot('2026-10-28', '09:00', '10:00'), null),
    );
    expect((overClosure['conflicts'] as Array<{ code: string }>).map((c) => c.code)).toContain(
      'closure',
    );
  });

  it('SPK-SCHED-011 / §4.7 invariant 4: the database itself rejects a hold row over a reservation or another hold, and a unit row with two owners or none', async () => {
    const game = await book(scheduler(), pitch.northHalfId, '2026-11-03', '10:00', '11:00');
    const hold = await holds.place(desk, slot('2026-11-03', '13:00', '14:00'), null);
    const unitRow = (range: [string, string], owner: Record<string, unknown>) =>
      t.db
        .insertInto('reservation_units')
        .values({
          id: newId(),
          organization_id: t.organizationId,
          reservation_id: null,
          event_id: null,
          slot_hold_id: null,
          hold_expires_at: null,
          conflict_unit_id: pitch.units.north,
          occupied: tstzrange(at('2026-11-03', range[0]), at('2026-11-03', range[1])),
          ...owner,
        })
        .execute();
    const holdOwner = { slot_hold_id: hold.id, hold_expires_at: new Date('2026-10-19T12:15:00Z') };
    // over the game's reservation, and over the hold's own rows: the exclusion constraint
    await expect(unitRow(['10:30', '11:30'], holdOwner)).rejects.toThrow(
      /reservation_units_no_overlap/,
    );
    await expect(unitRow(['13:30', '14:30'], holdOwner)).rejects.toThrow(
      /reservation_units_no_overlap/,
    );
    // no owner, both owners, a hold row without its expiry
    await expect(unitRow(['16:00', '17:00'], {})).rejects.toThrow(/reservation_units_one_owner/);
    const reservation = await t.db
      .selectFrom('reservations')
      .select('id')
      .where('event_id', '=', game.id)
      .executeTakeFirstOrThrow();
    await expect(
      unitRow(['16:00', '17:00'], {
        ...holdOwner,
        event_id: game.id,
        reservation_id: reservation.id,
      }),
    ).rejects.toThrow(/reservation_units_one_owner/);
    await expect(unitRow(['16:00', '17:00'], { slot_hold_id: hold.id })).rejects.toThrow(
      /reservation_units_one_owner/,
    );
    // the record's own checks: an ended hold names when; a consumed one names the record
    await expect(
      t.db
        .updateTable('slot_holds')
        .set({ status: 'released' })
        .where('id', '=', hold.id)
        .execute(),
    ).rejects.toThrow(/slot_holds_end_fact/);
    await expect(
      t.db
        .updateTable('slot_holds')
        .set({ status: 'consumed', ended_at: new Date() })
        .where('id', '=', hold.id)
        .execute(),
    ).rejects.toThrow(/slot_holds_consumed_names_record/);
    await holds.release(desk, hold.id, {}, null);
  });

  it('SPK-SCHED-011: two staff hold the same slot at once and exactly one wins (PostgreSQL: truly concurrent; PGlite: one after the other)', async () => {
    const attempts = await Promise.all(
      [desk, colleague, manager].map((who) =>
        codeOf(holds.place(who, slot('2026-11-05', '09:00', '10:30'), null)),
      ),
    );
    expect(attempts.filter((a) => a === 'OK')).toHaveLength(1);
    expect(attempts.filter((a) => a === 'RESOURCE_CONFLICT')).toHaveLength(2);
    const live = await t.db
      .selectFrom('slot_holds')
      .select('id')
      .where('status', '=', 'active')
      .where('held', '=', tstzrange(at('2026-11-05', '09:00'), at('2026-11-05', '10:30')))
      .execute();
    expect(live).toHaveLength(1);
    // a hold and a booking racing for the same range: one of them, never both
    const race = await Promise.all([
      codeOf(holds.place(desk, slot('2026-11-05', '14:00', '15:00'), null)),
      codeOf(book(scheduler(), pitch.pitchId, '2026-11-05', '14:00', '15:00')),
    ]);
    expect(race.filter((a) => a === 'OK')).toHaveLength(1);
    expect(race.filter((a) => a === 'RESOURCE_CONFLICT')).toHaveLength(1);
    for (const row of await t.db
      .selectFrom('slot_holds')
      .select(['id', 'held_by_person_id'])
      .where('status', '=', 'active')
      .execute()) {
      await holds.release(manager, row.id, {}, null);
    }
  });

  it('SPK-SCHED-011: "Keep holding" gives a new expiry from now, once (the policy), only to the holder; a kept hold still blocks', async () => {
    const hold = await holds.place(desk, slot('2026-11-07', '09:00', '10:30'), null);
    t.clock.advance(13 * 60_000);
    expect(await codeOf(holds.extend(colleague, hold.id, {}, null))).toBe('ACCESS_DENIED');
    const res = await post(deskAuth, `/v1/slot-holds/${hold.id}/extend`, {
      expectedRevision: hold.revision,
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({
      status: 'active',
      extensions: 1,
      extensionsRemaining: 0,
      expiresAt: '2026-10-19T12:28:00.000Z',
      revision: hold.revision + 1,
    });
    // past the first expiry, inside the new one: still held
    t.clock.advance(5 * 60_000);
    expect(await codeOf(book(scheduler(), pitch.pitchId, '2026-11-07', '09:00', '10:00'))).toBe(
      'RESOURCE_CONFLICT',
    );
    // the policy allows one extension
    const again = await post(deskAuth, `/v1/slot-holds/${hold.id}/extend`, {});
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({ code: 'HOLD_EXTENSION_LIMIT', maxExtensions: 1 });
    // a stale revision is refused
    const stale = await post(deskAuth, `/v1/slot-holds/${hold.id}/release`, {
      expectedRevision: hold.revision,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');
    await holds.release(desk, hold.id, {}, null);
  });

  it('SPK-SCHED-011: a hold expires by itself and frees the slot at once, before any job runs; the job then records the expiry once', async () => {
    const hold = await holds.place(desk, slot('2026-11-09', '09:00', '10:30'), null);
    t.clock.advance(15 * 60_000);
    // at 0 the hold reads as expired and is no longer on the schedule
    expect((await holds.get(desk, hold.id)).status).toBe('expired');
    const listed = await holds.list(desk, {
      facilityId: t.facilityId,
      start: at('2026-11-09', '00:00'),
      end: at('2026-11-10', '00:00'),
    });
    expect(listed.items).toHaveLength(0);
    // it cannot be kept any more: a plain refusal that writes nothing (the record of the expiry
    // is made by the next writer on its units or by the job, never by a unit that rolls back)
    expect(await codeOf(holds.extend(desk, hold.id, {}, null))).toBe('RESOURCE_CONFLICT');
    expect(await detailsOf(holds.extend(desk, hold.id, {}, null))).toMatchObject({
      code: 'HOLD_EXPIRED',
      slotHoldId: hold.id,
    });
    const kept = await post(deskAuth, `/v1/slot-holds/${hold.id}/extend`, {});
    expect(kept.status).toBe(409);
    expect(kept.body.message).toBe('This hold has expired.');
    expect(
      await t.db
        .selectFrom('slot_holds')
        .select(['status', 'extensions', 'revision'])
        .where('id', '=', hold.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'active', extensions: 0, revision: hold.revision });
    expect((await holds.get(desk, hold.id)).status).toBe('expired');
    // a colleague takes the slot at once: their command releases the lapsed rows itself
    const other = await holds.place(colleague, slot('2026-11-09', '09:00', '10:30'), null);
    expect(other.status).toBe('active');
    expect(await activeUnits(hold.id)).toBe(0);
    const row = await t.db
      .selectFrom('slot_holds')
      .select(['status', 'end_reason', 'ended_at'])
      .where('id', '=', hold.id)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({ status: 'expired', end_reason: 'expired' });
    await holds.release(colleague, other.id, {}, null);

    // a hold nobody touches is expired by the job; a second run finds nothing (replay-safe)
    const idle = await holds.place(desk, slot('2026-11-09', '13:00', '14:00'), null);
    t.clock.advance(16 * 60_000);
    const [first] = await t.runPeriodicJobs([EXPIRE_SLOT_HOLDS_JOB]);
    expect(first).toMatchObject({ processed: 1 });
    const [second] = await t.runPeriodicJobs([EXPIRE_SLOT_HOLDS_JOB]);
    expect(second).toMatchObject({ processed: 0 });
    expect(await activeUnits(idle.id)).toBe(0);
    // once the expiry is recorded, keeping the hold gets the same plain refusal as before
    const keptAfterJob = await post(deskAuth, `/v1/slot-holds/${idle.id}/extend`, {});
    expect(keptAfterJob.status).toBe(409);
    expect(keptAfterJob.body.message).toBe('This hold has expired.');
    expect(keptAfterJob.body.details).toMatchObject({ code: 'HOLD_EXPIRED', slotHoldId: idle.id });
    const audits = await t.db
      .selectFrom('audit_records')
      .select('action')
      .where('target_id', '=', idle.id)
      .orderBy('occurred_at')
      .execute();
    expect(audits.map((a) => a.action)).toEqual([
      'scheduling.slot_hold_placed',
      'scheduling.slot_hold_expired',
    ]);
    // and an event can be booked where the lapsed hold was, with the job never having run for it
    const lapsed = await holds.place(desk, slot('2026-11-09', '16:00', '17:00'), null);
    t.clock.advance(15 * 60_000);
    expect(await codeOf(book(scheduler(), pitch.northHalfId, '2026-11-09', '16:00', '17:00'))).toBe(
      'OK',
    );
    expect((await holds.get(desk, lapsed.id)).status).toBe('expired');
  });

  it('SPK-SCHED-011: releasing frees the slot at once; the holder or a managing role releases, a colleague at the desk does not; release is replay-safe', async () => {
    const hold = await holds.place(desk, slot('2026-11-11', '09:00', '10:30'), null);
    const refused = await post(colleagueAuth, `/v1/slot-holds/${hold.id}/release`, {});
    expect(refused.status).toBe(403);
    const released = await post(deskAuth, `/v1/slot-holds/${hold.id}/release`, {});
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    expect(released.body).toMatchObject({ status: 'released', extensionsRemaining: 0 });
    expect((await holds.release(desk, hold.id, {}, null)).status).toBe('released');
    expect(await codeOf(book(scheduler(), pitch.pitchId, '2026-11-11', '09:00', '10:00'))).toBe(
      'OK',
    );

    const theirs = await holds.place(colleague, slot('2026-11-11', '13:00', '14:00'), null);
    expect((await holds.release(manager, theirs.id, { reason: 'Desk closed' }, null)).status).toBe(
      'released',
    );
  });

  it('SPK-SCHED-011: a consumed hold releases its range to the consumer inside the same unit of work, only for a time inside the held range, and a failed unit leaves the hold standing', async () => {
    const hold = await holds.place(desk, slot('2026-11-13', '09:00', '10:30'), null);
    const bookingId = newId();
    const uow = t.app.get(UnitOfWork);
    const time = (day: string, from: string, to: string) => ({
      start: new Date(at(day, from)),
      end: new Date(at(day, to)),
    });
    const held = time('2026-11-13', '09:00', '10:30');
    // the booking's unit fails after consuming: everything rolls back, the hold still holds
    await expect(
      uow.run(async ({ trx }) => {
        await holds.consume(
          trx,
          desk,
          hold.id,
          { type: 'booking', id: bookingId, resourceIds: [pitch.pitchId], ...held },
          null,
        );
        throw new Error('the booking was refused later');
      }),
    ).rejects.toThrow('the booking was refused later');
    expect((await holds.get(desk, hold.id)).status).toBe('active');
    expect(await activeUnits(hold.id)).toBe(2);

    // only the holder, only for the held space
    await expect(
      uow.run(({ trx }) =>
        holds.consume(
          trx,
          colleague,
          hold.id,
          { type: 'booking', id: bookingId, resourceIds: [pitch.pitchId], ...held },
          null,
        ),
      ),
    ).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(
      uow.run(({ trx }) =>
        holds.consume(
          trx,
          desk,
          hold.id,
          { type: 'booking', id: bookingId, resourceIds: [newId()], ...held },
          null,
        ),
      ),
    ).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      details: { code: 'HOLD_SPACE_MISMATCH' },
    });
    // only for a time inside the held range: later the same day, or running past its end
    for (const outside of [
      time('2026-11-13', '15:00', '16:00'),
      time('2026-11-13', '10:00', '11:00'),
      time('2026-11-13', '08:30', '09:30'),
    ]) {
      await expect(
        uow.run(({ trx }) =>
          holds.consume(
            trx,
            desk,
            hold.id,
            { type: 'booking', id: bookingId, resourceIds: [pitch.pitchId], ...outside },
            null,
          ),
        ),
      ).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: { code: 'HOLD_RANGE_MISMATCH' },
      });
    }
    expect((await holds.get(desk, hold.id)).status).toBe('active');
    expect(await activeUnits(hold.id)).toBe(2);

    // consume and take the units in one transaction
    await uow.run(async ({ trx }) => {
      await holds.consume(
        trx,
        desk,
        hold.id,
        { type: 'booking', id: bookingId, resourceIds: [pitch.pitchId], ...held },
        null,
      );
    });
    const consumed = await holds.get(desk, hold.id);
    expect(consumed).toMatchObject({
      status: 'consumed',
      consumedBy: { type: 'booking', id: bookingId },
    });
    expect(await activeUnits(hold.id)).toBe(0);
    // an ended hold gives nothing a second time
    await expect(
      uow.run(({ trx }) =>
        holds.consume(
          trx,
          desk,
          hold.id,
          { type: 'booking', id: newId(), resourceIds: [pitch.pitchId], ...held },
          null,
        ),
      ),
    ).rejects.toMatchObject({ code: 'RESOURCE_CONFLICT', details: { code: 'HOLD_ENDED' } });

    // a hold whose time has passed cannot be booked from
    const late = await holds.place(desk, slot('2026-11-13', '13:00', '14:00'), null);
    t.clock.advance(15 * 60_000);
    await expect(
      uow.run(({ trx }) =>
        holds.consume(
          trx,
          desk,
          late.id,
          {
            type: 'booking',
            id: newId(),
            resourceIds: [pitch.pitchId],
            ...time('2026-11-13', '13:00', '14:00'),
          },
          null,
        ),
      ),
    ).rejects.toMatchObject({ code: 'RESOURCE_CONFLICT', details: { code: 'HOLD_EXPIRED' } });
  });

  it('SPK-SCHED-011: limits are policy: a range longer than the policy allows, a range already over, and a fourth live hold by one person are refused; a facility overrides the length', async () => {
    expect(
      await detailsOf(holds.place(desk, slot('2026-11-16', '08:00', '18:00'), null)),
    ).toMatchObject({ code: 'HOLD_RANGE_TOO_LONG', maxRangeMinutes: 480 });
    expect(
      await detailsOf(holds.place(desk, slot('2026-10-18', '09:00', '10:00'), null)),
    ).toMatchObject({
      code: 'HOLD_IN_THE_PAST',
    });
    const mine: string[] = [];
    for (const from of ['08:00', '10:00', '12:00']) {
      const to = `${String(Number(from.slice(0, 2)) + 1).padStart(2, '0')}:00`;
      mine.push((await holds.place(desk, slot('2026-11-17', from, to), null)).id);
    }
    expect(
      await detailsOf(holds.place(desk, slot('2026-11-17', '14:00', '15:00'), null)),
    ).toMatchObject({ code: 'HOLD_LIMIT_REACHED', maxLivePerPerson: 3 });
    for (const id of mine) await holds.release(desk, id, {}, null);

    await t.db
      .updateTable('facilities')
      .set({
        settings: JSON.stringify({
          scheduling: { slotHold: { minutes: 20, maxExtensions: 2, warnSeconds: 180 } },
        }),
      })
      .where('id', '=', t.facilityId)
      .execute();
    const now = t.clock.now().getTime();
    const longer = await holds.place(desk, slot('2026-11-17', '16:00', '17:00'), null);
    expect(new Date(longer.expiresAt).getTime() - now).toBe(20 * 60_000);
    expect(longer).toMatchObject({ extensionsRemaining: 2, warnSeconds: 180 });
    await holds.release(desk, longer.id, {}, null);
    await t.db
      .updateTable('facilities')
      .set({ settings: JSON.stringify({}) })
      .where('id', '=', t.facilityId)
      .execute();
  });

  it('PA-18 / DEC-016: with slot_holds off a new hold is refused as turned off; a hold placed earlier still reads, blocks, is kept, released and expired', async () => {
    const hold = await holds.place(desk, slot('2026-11-19', '09:00', '10:30'), null);
    await t.disableCapability('slot_holds');
    try {
      const refused = await post(deskAuth, '/v1/slot-holds', slot('2026-11-19', '13:00', '14:00'));
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({
        code: 'CAPABILITY_DISABLED',
        capability: 'slot_holds',
      });
      expect((await holds.get(desk, hold.id)).status).toBe('active');
      expect(await codeOf(book(scheduler(), pitch.pitchId, '2026-11-19', '09:00', '10:00'))).toBe(
        'RESOURCE_CONFLICT',
      );
      expect((await holds.extend(desk, hold.id, {}, null)).extensions).toBe(1);
      expect((await holds.release(desk, hold.id, {}, null)).status).toBe('released');
      // and with no hold anywhere, scheduling behaves exactly as before the amendment
      expect(await codeOf(book(scheduler(), pitch.pitchId, '2026-11-19', '09:00', '10:00'))).toBe(
        'OK',
      );
    } finally {
      await t.enableCapability('slot_holds');
    }
  });
});
