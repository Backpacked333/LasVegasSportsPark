import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Outbox, UnitOfWork } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { EnrollmentEvents } from '../enrollment.events';
import {
  acknowledge,
  adult,
  basketWith,
  child,
  drain,
  enrollmentTestApp,
  offering,
  post,
  rejectsWith,
  staff,
  type Actor,
  type OfferingSetup,
} from './support';

const HOUR = 3_600_000;

/**
 * PA-19 part 1 (SPK-REG-013, DEC-121; handoff S 2c): extending a waitlist offer, and the
 * organization's choice whether a freed place is offered to the next family by itself. Proposed
 * behaviour behind the `waitlist_offer_rules` switch; off, the waitlist is SPK-REG-008 unchanged.
 */
describe('waitlist offer rules (PA-19, SPK-REG-013)', () => {
  let t: TestApp;
  let programManager: Actor;
  let generalManager: Actor;
  let frontDesk: Actor;
  let admin: Actor;

  beforeAll(async () => {
    t = await enrollmentTestApp({ capabilities: ['pickup_sessions', 'waitlist_offer_rules'] });
    programManager = await staff(t, ['program_manager']);
    generalManager = await staff(t, ['general_manager']);
    frontDesk = await staff(t, ['front_desk']);
    admin = await staff(t, ['system_administrator']);
  });
  afterAll(async () => {
    await t.close();
  });

  interface Queue {
    setup: OfferingSetup;
    holder: { owner: Actor; basketId: string };
    families: Actor[];
    kids: string[];
    entries: string[];
  }

  /** A one-seat offering whose seat is held by a basket, with `waiting` families in line. */
  async function fullOffering(waiting: number): Promise<Queue> {
    const setup = await offering(t, { capacityUnits: [{ unit: 'seats', limit: 1 }] });
    const owner = await adult(t);
    const ownerKid = await child(t, [owner]);
    await acknowledge(t, setup, ownerKid, owner.personId);
    const basket = await basketWith(t, owner, [
      { participantPersonId: ownerKid, offeringId: setup.offeringId },
    ]);
    const held = await post(t, `/v1/baskets/${basket.id}/hold`, owner.header, {});
    expect(held.status, JSON.stringify(held.body)).toBe(200);
    const families: Actor[] = [];
    const kids: string[] = [];
    const entries: string[] = [];
    for (let i = 0; i < waiting; i += 1) {
      const family = await adult(t);
      const kid = await child(t, [family]);
      await acknowledge(t, setup, kid, family.personId);
      const joined = await post(t, '/v1/waitlist-entries', family.header, {
        offeringId: setup.offeringId,
        participantPersonId: kid,
        intent: 'youth',
      });
      expect(joined.status, JSON.stringify(joined.body)).toBe(201);
      families.push(family);
      kids.push(kid);
      entries.push(joined.body.id as string);
      t.clock.advance(1000);
    }
    return { setup, holder: { owner, basketId: basket.id as string }, families, kids, entries };
  }

  /** The holder lets the seat go; the outbox runs. */
  async function freeThePlace(q: Queue): Promise<void> {
    const released = await post(
      t,
      `/v1/baskets/${q.holder.basketId}/release`,
      q.holder.owner.header,
      { reason: 'changed plans' },
    );
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    await drain(t);
  }

  const entryOf = async (q: Queue, i: number) =>
    (await t.http.get(`/v1/waitlist-entries/${q.entries[i]!}`).set(q.families[i]!.header)).body as {
      id: string;
      status: string;
      revision: number;
      offers: Array<{
        id: string;
        status: string;
        expiresAt: string;
        revision: number;
        extensionCount: number;
        extendedMinutes: number;
      }>;
    };

  const seatPool = (offeringId: string) =>
    t.db
      .selectFrom('capacity_pools')
      .selectAll()
      .where('offering_id', '=', offeringId)
      .where('scope_type', '=', 'offering')
      .where('constraint_kind', '=', 'commercial')
      .executeTakeFirstOrThrow();

  /** Moves the test clock forward to an instant (it never goes back). */
  const setClock = (ms: number) => t.clock.advance(ms - t.clock.now().getTime());

  const setSwitch = async (event: 'enable' | 'disable') => {
    const res = await post(
      t,
      `/v1/admin/capabilities/waitlist_offer_rules/${event}`,
      admin.header,
      { decisionReference: 'DEC-121', reason: `waitlist offer rules ${event}d for the test` },
    );
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await drain(t);
  };

  it('SPK-REG-013: staff extend an offer in flight; its place stays held to the new expiry and the family is told "More time to decide"', async () => {
    const q = await fullOffering(2);
    await freeThePlace(q);
    const before = await entryOf(q, 0);
    expect(before.status).toBe('offered');
    const offer = before.offers[0]!;
    expect(offer).toMatchObject({ status: 'offered', extensionCount: 0, extendedMinutes: 0 });

    const extended = await post(
      t,
      `/v1/waitlist-offers/${offer.id}/extend`,
      programManager.header,
      { hours: 12, expectedRevision: offer.revision, reason: 'The family asked for the evening' },
    );
    expect(extended.status, JSON.stringify(extended.body)).toBe(200);
    const newExpiry = new Date(Date.parse(offer.expiresAt) + 12 * HOUR).toISOString();
    expect(extended.body).toMatchObject({
      id: offer.id,
      status: 'offered',
      expiresAt: newExpiry,
      extensionCount: 1,
      extendedMinutes: 720,
      revision: offer.revision + 1,
    });
    // The hold that reserves the place moved with the offer: still one place held, once.
    const holds = await t.db
      .selectFrom('holds')
      .select(['status', 'expires_at'])
      .where('owner_kind', '=', 'waitlist_offer')
      .where('owner_id', '=', offer.id)
      .execute();
    expect(holds.length).toBeGreaterThan(0);
    for (const hold of holds) {
      expect(hold.status).toBe('active');
      expect(new Date(hold.expires_at).toISOString()).toBe(newExpiry);
    }
    expect(await seatPool(q.setup.offeringId)).toMatchObject({ capacity: 1, held: 1 });
    // Audited with who, the reason and both expiries.
    const audit = await t.db
      .selectFrom('audit_records')
      .selectAll()
      .where('action', '=', 'enrollment.extend_waitlist_offer')
      .where('target_id', '=', offer.id)
      .execute();
    expect(audit).toHaveLength(1);
    expect(audit[0]!.reason).toBe('The family asked for the evening');
    // The family is told through the notice pipeline, once, about this offer, privately.
    await drain(t);
    const notices = await t.db
      .selectFrom('notifications')
      .selectAll()
      .where('kind', '=', 'waitlist_offer')
      .where('subject_id', '=', offer.id)
      .orderBy('created_at')
      .execute();
    expect(notices.map((n) => n.title)).toEqual(['A place is available', 'More time to decide']);
    expect(notices[1]).toMatchObject({ protected: true });
    expect(notices[1]!.body).toContain('12 hours longer');
    // Both open the family's place on the waitlist, where the offer is accepted.
    expect(notices.map((n) => n.details_after)).toEqual([
      { waitlistEntryId: before.id },
      { waitlistEntryId: before.id },
    ]);

    // The original expiry passes: the earlier timer finds the hold not yet due. Nothing moves.
    setClock(Date.parse(offer.expiresAt) + 1000);
    await drain(t);
    expect((await entryOf(q, 0)).status).toBe('offered');
    expect((await entryOf(q, 1)).status).toBe('waiting');
    // The new expiry passes: the offer runs out and the place goes to the next family.
    setClock(Date.parse(newExpiry) + 1000);
    await drain(t);
    const lapsed = await entryOf(q, 0);
    expect(lapsed.status).toBe('waiting');
    expect(lapsed.offers.map((o) => o.status)).toEqual(['expired']);
    expect((await entryOf(q, 1)).status).toBe('offered');
  });

  it('SPK-REG-013: an extension is bounded by policy (steps, count, total), checks the revision and is safe to repeat', async () => {
    const q = await fullOffering(1);
    await freeThePlace(q);
    const offer = (await entryOf(q, 0)).offers[0]!;
    const path = `/v1/waitlist-offers/${offer.id}/extend`;

    const wrongStep = await post(t, path, programManager.header, { hours: 5 });
    expect(wrongStep.status, JSON.stringify(wrongStep.body)).toBe(400);
    expect(wrongStep.body.details).toMatchObject({
      code: 'EXTENSION_STEP_NOT_ALLOWED',
      stepsHours: [12, 24],
    });
    const stale = await post(t, path, programManager.header, {
      hours: 24,
      expectedRevision: offer.revision + 5,
    });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('STALE_REVISION');

    // The same request sent twice (one Idempotency-Key) extends once.
    const idempotencyKey = `k-${newId()}`;
    const send = () =>
      t.http
        .post(path)
        .set(programManager.header)
        .set('Idempotency-Key', idempotencyKey)
        .send({ hours: 24, expectedRevision: offer.revision });
    const first = await send();
    const replay = await send();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(first.body);
    expect(first.body).toMatchObject({ extensionCount: 1, extendedMinutes: 1440 });

    const second = await post(t, path, programManager.header, { hours: 24 });
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body).toMatchObject({ extensionCount: 2, extendedMinutes: 2880 });
    expect(second.body.expiresAt).toBe(
      new Date(Date.parse(offer.expiresAt) + 48 * HOUR).toISOString(),
    );
    const third = await post(t, path, programManager.header, { hours: 12 });
    expect(third.status, JSON.stringify(third.body)).toBe(409);
    expect(third.body.details).toMatchObject({
      code: 'OFFER_EXTENSION_LIMIT',
      maxExtensions: 2,
      maxTotalHours: 48,
    });
    const audits = await t.db
      .selectFrom('audit_records')
      .select('id')
      .where('action', '=', 'enrollment.extend_waitlist_offer')
      .where('target_id', '=', offer.id)
      .execute();
    expect(audits).toHaveLength(2);

    // An offer that is no longer open cannot be given time.
    const declined = await post(
      t,
      `/v1/waitlist-offers/${offer.id}/decline`,
      q.families[0]!.header,
      {},
    );
    expect(declined.status).toBe(200);
    const closed = await post(t, path, programManager.header, { hours: 12 });
    expect(closed.status).toBe(409);
    expect(closed.body.code).toBe('INVALID_TRANSITION');
  });

  it('SPK-REG-013: only program staff extend; the desk is refused and another household never learns the offer exists', async () => {
    const q = await fullOffering(1);
    await freeThePlace(q);
    const offer = (await entryOf(q, 0)).offers[0]!;
    const path = `/v1/waitlist-offers/${offer.id}/extend`;
    expect((await post(t, path, frontDesk.header, { hours: 12 })).status).toBe(403);
    // The family itself may read its offer but not give itself time.
    expect((await post(t, path, q.families[0]!.header, { hours: 12 })).status).toBe(403);
    const stranger = await adult(t);
    const hidden = await post(t, path, stranger.header, { hours: 12 });
    expect(hidden.status).toBe(404);
    expect(
      (await post(t, `/v1/waitlist-offers/${newId()}/extend`, programManager.header, { hours: 12 }))
        .status,
    ).toBe(404);
    expect((await entryOf(q, 0)).offers[0]).toMatchObject({ extensionCount: 0 });
  });

  it('SPK-REG-013: the setting is read by staff, changed only by a general manager or system administrator, with a reason', async () => {
    const read = await t.http.get('/v1/waitlist-settings').set(programManager.header);
    expect(read.status, JSON.stringify(read.body)).toBe(200);
    expect(read.body).toMatchObject({
      autoOfferNext: true,
      storedAutoOfferNext: true,
      rulesEnabled: true,
      canChange: false,
      offerHours: 48,
      extension: { stepsHours: [12, 24], maxExtensions: 2, maxTotalHours: 48 },
    });
    expect(
      (await t.http.get('/v1/waitlist-settings').set(generalManager.header)).body.canChange,
    ).toBe(true);
    const customer = await adult(t);
    expect((await t.http.get('/v1/waitlist-settings').set(customer.header)).status).toBe(403);
    // Program staff manage offers but do not choose the organization's rule.
    const refused = await post(t, '/v1/waitlist-settings', programManager.header, {
      autoOfferNext: false,
      reason: 'x',
    });
    expect(refused.status).toBe(403);
    expect(
      (await post(t, '/v1/waitlist-settings', generalManager.header, { autoOfferNext: false }))
        .status,
    ).toBe(400);
    expect(await t.db.selectFrom('waitlist_settings').selectAll().execute()).toEqual([]);
  });

  it('SPK-REG-013: with offering by itself off a freed place waits for staff and nobody jumps the queue; on again, it is offered', async () => {
    const q = await fullOffering(2);
    const off = await post(t, '/v1/waitlist-settings', generalManager.header, {
      autoOfferNext: false,
      reason: 'Staff call each family this week',
    });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body).toMatchObject({ autoOfferNext: false, storedAutoOfferNext: false });
    try {
      await freeThePlace(q);
      expect((await entryOf(q, 0)).status).toBe('waiting');
      expect(await seatPool(q.setup.offeringId)).toMatchObject({ held: 0, committed: 0 });
      // The free place is still the waitlist's: a newcomer cannot take it (waitlist first).
      const newcomer = await adult(t);
      const newKid = await child(t, [newcomer]);
      await acknowledge(t, q.setup, newKid, newcomer.personId);
      const basket = await basketWith(t, newcomer, [
        { participantPersonId: newKid, offeringId: q.setup.offeringId },
      ]);
      expect((await post(t, `/v1/baskets/${basket.id}/hold`, newcomer.header, {})).status).toBe(
        409,
      );
      // Staff hand the place on with the module's own offer command, in the queue's order.
      const outOfTurn = await post(
        t,
        `/v1/waitlist-entries/${q.entries[1]!}/offer`,
        programManager.header,
        { reason: 'next family' },
      );
      expect(outOfTurn.status).toBe(400);
      const offered = await post(
        t,
        `/v1/waitlist-entries/${q.entries[0]!}/offer`,
        programManager.header,
        { reason: 'next family' },
      );
      expect(offered.status, JSON.stringify(offered.body)).toBe(200);
      await drain(t);
      expect((await entryOf(q, 0)).status).toBe('offered');
      // The first family passes: the place is free again and, still paused, waits.
      const offer = (await entryOf(q, 0)).offers[0]!;
      expect(
        (await post(t, `/v1/waitlist-offers/${offer.id}/decline`, q.families[0]!.header, {}))
          .status,
      ).toBe(200);
      await drain(t);
      expect((await entryOf(q, 1)).status).toBe('waiting');

      // Choosing what already applies changes nothing (no second audit row, no revision bump).
      const same = await post(t, '/v1/waitlist-settings', generalManager.header, {
        autoOfferNext: false,
        reason: 'again',
      });
      expect(same.status).toBe(200);
      expect(same.body.revision).toBe(off.body.revision);
    } finally {
      const on = await post(t, '/v1/waitlist-settings', generalManager.header, {
        autoOfferNext: true,
        reason: 'Back to offering by itself',
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      expect(on.body.autoOfferNext).toBe(true);
      await drain(t);
    }
    // Turning it on offers the free place to whoever is next, through the same handler.
    expect((await entryOf(q, 1)).status).toBe('offered');
    const audits = await t.db
      .selectFrom('audit_records')
      .select(['reason'])
      .where('action', '=', 'enrollment.change_waitlist_settings')
      .orderBy('occurred_at')
      .execute();
    expect(audits.map((a) => a.reason)).toEqual([
      'Staff call each family this week',
      'Back to offering by itself',
    ]);
  });

  it('SPK-REG-013: with the switch off the waitlist is unchanged: no extension, no setting, and a paused organization offers by itself again', async () => {
    const paused = await post(t, '/v1/waitlist-settings', generalManager.header, {
      autoOfferNext: false,
      reason: 'Paused before the switch goes off',
    });
    expect(paused.status, JSON.stringify(paused.body)).toBe(200);
    const q = await fullOffering(1);
    await freeThePlace(q);
    expect((await entryOf(q, 0)).status).toBe('waiting');

    await setSwitch('disable');
    try {
      // Switching the rule off ends the pause: the free place is offered as SPK-REG-008 has it.
      const entry = await entryOf(q, 0);
      expect(entry.status).toBe('offered');
      const settings = await t.http.get('/v1/waitlist-settings').set(generalManager.header);
      expect(settings.body).toMatchObject({
        autoOfferNext: true,
        storedAutoOfferNext: false,
        rulesEnabled: false,
        canChange: false,
      });
      const offer = entry.offers[0]!;
      const refused = await post(
        t,
        `/v1/waitlist-offers/${offer.id}/extend`,
        programManager.header,
        { hours: 12 },
      );
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({
        code: 'CAPABILITY_DISABLED',
        capability: 'waitlist_offer_rules',
      });
      const change = await post(t, '/v1/waitlist-settings', generalManager.header, {
        autoOfferNext: true,
        reason: 'x',
      });
      expect(change.status).toBe(403);
      expect(change.body.details).toMatchObject({ code: 'CAPABILITY_DISABLED' });
      expect((await entryOf(q, 0)).offers[0]).toMatchObject({
        expiresAt: offer.expiresAt,
        extensionCount: 0,
      });
      // The offer expires at the policy's window and the family requeues, as it always did.
      setClock(Date.parse(offer.expiresAt) + 1000);
      await drain(t);
      expect((await entryOf(q, 0)).offers.map((o) => o.status)).toContain('expired');
    } finally {
      await setSwitch('enable');
      const on = await post(t, '/v1/waitlist-settings', generalManager.header, {
        autoOfferNext: true,
        reason: 'Restored for the other tests',
      });
      expect(on.status, JSON.stringify(on.body)).toBe(200);
      await drain(t);
    }
  });

  it('SPK-REG-013: offering the next family is idempotent under replay, and the database refuses two live offers for one place', async () => {
    const q = await fullOffering(2);
    await freeThePlace(q);
    const offer = (await entryOf(q, 0)).offers[0]!;
    const pool = await seatPool(q.setup.offeringId);
    // The same freed-capacity fact delivered again (a replay) makes no second offer.
    const uow = t.app.get(UnitOfWork);
    const outbox = t.app.get(Outbox);
    for (let i = 0; i < 2; i += 1) {
      await uow.run(({ trx }) =>
        outbox.enqueue(trx, EnrollmentEvents.capacityReleased, {
          organizationId: t.organizationId,
          aggregateType: 'capacity_pool',
          aggregateId: pool.id,
          correlationId: null,
          payload: {
            organizationId: t.organizationId,
            poolId: pool.id,
            quantity: 1,
            cause: 'replay',
          },
        }),
      );
    }
    await drain(t);
    const offers = await t.db
      .selectFrom('waitlist_offers')
      .selectAll()
      .where('pool_id', '=', pool.id)
      .where('status', '=', 'offered')
      .execute();
    expect(offers.map((o) => o.id)).toEqual([offer.id]);
    expect((await entryOf(q, 1)).status).toBe('waiting');
    expect(await seatPool(q.setup.offeringId)).toMatchObject({ capacity: 1, held: 1 });

    const live = offers[0]!;
    const second = {
      id: newId(),
      organization_id: t.organizationId,
      waitlist_entry_id: q.entries[1]!,
      pool_id: pool.id,
      quantity: 1,
      offered_at: t.clock.now(),
      expires_at: new Date(t.clock.now().getTime() + HOUR),
      status: 'offered' as const,
    };
    // One hold backs one offer: a second offer on the same held place is refused.
    expect(
      await rejectsWith(
        t.db
          .insertInto('waitlist_offers')
          .values({ ...second, hold_id: live.hold_id })
          .execute(),
      ),
    ).toBe('23505');
    // A second live offer needs a second hold, and the pool has no place left to hold.
    expect(
      await rejectsWith(
        t.db
          .updateTable('capacity_pools')
          .set((eb) => ({ held: eb('held', '+', 1) }))
          .where('id', '=', pool.id)
          .execute(),
      ),
    ).toBe('23514');
    // One open offer per family.
    expect(
      await rejectsWith(
        t.db
          .insertInto('waitlist_offers')
          .values({ ...second, waitlist_entry_id: q.entries[0]!, hold_id: live.hold_id })
          .execute(),
      ),
    ).toBe('23505');
    // The extension record cannot disagree with itself.
    expect(
      await rejectsWith(
        t.db
          .updateTable('waitlist_offers')
          .set({ extension_count: 1 })
          .where('id', '=', live.id)
          .execute(),
      ),
    ).toBe('23514');
  });

  it('SPK-REG-013: an extension racing the offer running out has one outcome; the place is never held twice', async () => {
    const q = await fullOffering(2);
    await freeThePlace(q);
    const offer = (await entryOf(q, 0)).offers[0]!;
    // The offer's time is up; the expiry timer and two extensions arrive together.
    setClock(Date.parse(offer.expiresAt) + 1000);
    const [a, b] = await Promise.all([
      post(t, `/v1/waitlist-offers/${offer.id}/extend`, programManager.header, { hours: 12 }),
      post(t, `/v1/waitlist-offers/${offer.id}/extend`, generalManager.header, { hours: 24 }),
      drain(t),
    ]);
    // Past its expiry an offer is not revived: its place is on its way to the next family.
    expect([a.status, b.status]).toEqual([409, 409]);
    await drain(t);
    const pool = await seatPool(q.setup.offeringId);
    expect(pool.held + pool.committed).toBeLessThanOrEqual(pool.capacity);
    const open = await t.db
      .selectFrom('waitlist_offers')
      .select(['id', 'waitlist_entry_id'])
      .where('pool_id', '=', pool.id)
      .where('status', '=', 'offered')
      .execute();
    expect(open).toHaveLength(1);
    expect(open[0]!.waitlist_entry_id).toBe(q.entries[1]!);

    // Two extensions of a live offer at once: each is applied whole, in turn, within the limit.
    const liveOffer = (await entryOf(q, 1)).offers[0]!;
    const results = await Promise.all(
      [12, 24, 24].map((hours) =>
        post(t, `/v1/waitlist-offers/${liveOffer.id}/extend`, programManager.header, { hours }),
      ),
    );
    const ok = results.filter((r) => r.status === 200);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(ok.length).toBeLessThanOrEqual(2);
    const row = await t.db
      .selectFrom('waitlist_offers')
      .selectAll()
      .where('id', '=', liveOffer.id)
      .executeTakeFirstOrThrow();
    expect(row.extension_count).toBe(ok.length);
    expect(row.extended_minutes).toBeLessThanOrEqual(48 * 60);
    expect(new Date(row.expires_at).getTime()).toBe(
      Date.parse(liveOffer.expiresAt) + row.extended_minutes * 60_000,
    );
    const holds = await t.db
      .selectFrom('holds')
      .select(['expires_at', 'status'])
      .where('owner_kind', '=', 'waitlist_offer')
      .where('owner_id', '=', liveOffer.id)
      .execute();
    for (const hold of holds) {
      expect(hold.status).toBe('active');
      expect(new Date(hold.expires_at).getTime()).toBe(new Date(row.expires_at).getTime());
    }
  });
});
