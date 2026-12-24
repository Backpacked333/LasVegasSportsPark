import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../../../kernel';
import type { TestApp } from '../../../testing';
import { createOfferingSessionFixture } from '../../catalog';
import { authHeaderForPerson, createStaffMemberFixture } from '../../identity';
import { seedOperatingHours } from '../../scheduling';
import { DESK_CODE_ALPHABET, DeskReservationStore } from '../services/desk-reservation.store';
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

interface BasketBody {
  id: string;
  revision: number;
  status: string;
  holdExpiresAt: string | null;
  holds: Array<{ status: string; expiresAt: string }>;
  lines: Array<{ outcome: string }>;
  deskReservation: {
    id: string;
    code: string;
    status: string;
    payBy: string;
    facility: { id: string; name: string; timezone: string };
  } | null;
}

/** A held basket of `parent` with one child per place in the offering. */
async function held(
  t: TestApp,
  parent: Actor,
  setup: OfferingSetup,
  places = 1,
  header = parent.header,
): Promise<BasketBody> {
  const lines = [];
  for (let i = 0; i < places; i += 1) {
    const participantPersonId = await child(t, [parent]);
    await acknowledge(t, setup, participantPersonId, parent.personId);
    lines.push({ participantPersonId, offeringId: setup.offeringId });
  }
  const basket = await basketWith(t, parent, lines, { header });
  const res = await post(t, `/v1/baskets/${basket.id}/hold`, header, {
    expectedRevision: basket.revision,
  });
  if (res.status !== 200) throw new Error(`hold ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as BasketBody;
}

const reserve = (t: TestApp, header: { Authorization: string }, basket: BasketBody) =>
  post(t, `/v1/baskets/${basket.id}/reserve-for-desk`, header, {
    expectedRevision: basket.revision,
  });

const read = async (t: TestApp, header: { Authorization: string }, id: string) =>
  (await t.http.get(`/v1/baskets/${id}`).set(header)).body as BasketBody;

const noticesAbout = (t: TestApp, reservationId: string) =>
  t.db
    .selectFrom('notifications')
    .innerJoin('notification_recipients', (join) =>
      join
        .onRef('notification_recipients.notification_id', '=', 'notifications.id')
        .onRef('notification_recipients.organization_id', '=', 'notifications.organization_id'),
    )
    .select([
      'notifications.kind',
      'notifications.title',
      'notifications.body',
      'notification_recipients.person_id',
    ])
    .where('notifications.subject_type', '=', 'desk_reservation')
    .where('notifications.subject_id', '=', reservationId)
    .orderBy('notifications.created_at')
    .execute();

describe('SPK-REG-006, SPK-PAY-012: reserve in the app, pay at the front desk', () => {
  let t: TestApp;
  let desk: Actor;

  beforeAll(async () => {
    t = await enrollmentTestApp();
    desk = await staff(t, ['front_desk']);
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-REG-006: keeps the held place until the deadline, with a short code, and tells the family', async () => {
    const parent = await adult(t);
    const setup = await offering(t, { capacityUnits: [{ unit: 'seats', limit: 1 }] });
    const basket = await held(t, parent, setup);

    // What reserving means is known before the family decides; nothing is written.
    const option = await t.http.get(`/v1/baskets/${basket.id}/desk-reservation`).set(parent.header);
    expect(option.status).toBe(200);
    expect(option.body).toMatchObject({
      available: true,
      refusal: null,
      // Monday 07:00 in Los Angeles: until 21:00 on Tuesday.
      payBy: '2026-11-04T05:00:00.000Z',
      facility: { id: t.facilityId, timezone: 'America/Los_Angeles' },
      reservation: null,
      cardPaymentAvailable: true,
    });
    expect((await read(t, parent.header, basket.id)).deskReservation).toBeNull();

    const reserved = await reserve(t, parent.header, basket);
    expect(reserved.status, JSON.stringify(reserved.body)).toBe(200);
    const body = reserved.body as BasketBody;
    expect(body.status).toBe('held');
    expect(body.holdExpiresAt).toBe('2026-11-04T05:00:00.000Z');
    expect(body.holds.map((h) => h.expiresAt)).toEqual(['2026-11-04T05:00:00.000Z']);
    expect(body.deskReservation).toMatchObject({
      status: 'waiting',
      payBy: '2026-11-04T05:00:00.000Z',
    });
    expect(body.deskReservation?.code).toMatch(new RegExp(`^[${DESK_CODE_ALPHABET}]{6}$`));

    // The ten-minute timer of the first hold no longer releases the place.
    t.clock.advance(11 * 60_000);
    await drain(t);
    expect((await read(t, parent.header, basket.id)).status).toBe('held');
    // Capacity is still enforced: the one seat is taken.
    const other = await adult(t);
    await expect(held(t, other, setup)).rejects.toThrow(/CAPACITY_UNAVAILABLE/);

    const notices = await noticesAbout(t, body.deskReservation!.id);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ kind: 'payment_attention', person_id: parent.personId });
    const code = body.deskReservation!.code;
    expect(notices[0]?.body).toContain(`Your code is ${code.slice(0, 3)}-${code.slice(3)}`);
    expect(notices[0]?.body).toContain('Tue, Nov 3, 9:00 PM');
    t.clock.set(new Date('2026-11-02T15:00:00Z'));
  });

  it('SPK-REG-006, SPK-COMMS-002: past the deadline the place is released and the family is told', async () => {
    const parent = await adult(t);
    const setup = await offering(t, { capacityUnits: [{ unit: 'seats', limit: 1 }] });
    const reserved = (await reserve(t, parent.header, await held(t, parent, setup)))
      .body as BasketBody;
    t.clock.set(new Date('2026-11-04T04:59:00Z'));
    await drain(t);
    expect((await read(t, parent.header, reserved.id)).status).toBe('held');
    t.clock.set(new Date('2026-11-04T05:00:01Z'));
    await drain(t);
    const after = await read(t, parent.header, reserved.id);
    expect(after.status).toBe('expired');
    expect(after.deskReservation).toMatchObject({ status: 'expired' });
    const notices = await noticesAbout(t, reserved.deskReservation!.id);
    expect(notices.map((n) => n.title)).toEqual([
      expect.stringMatching(/^Reserved: /),
      expect.stringMatching(/^Not paid yet: /),
      expect.stringMatching(/^Place released: /),
    ]);
    expect(notices.map((n) => n.kind)).toEqual([
      'payment_attention',
      'payment_attention',
      'registration_outcome',
    ]);
    expect(notices[2]?.body).toContain('was not paid for by Tue, Nov 3, 9:00 PM');
    expect(notices[2]?.body).toContain('Nothing was charged');
    // The seat is free for the next family.
    const next = await held(t, await adult(t), setup);
    expect(next.status).toBe('held');
    // The desk no longer lists it.
    const list = await t.http
      .get('/v1/desk-reservations')
      .query({ q: reserved.deskReservation!.code })
      .set(desk.header);
    expect(list.body.items).toEqual([]);
    t.clock.set(new Date('2026-11-02T15:00:00Z'));
  });

  it('SPK-REG-006, SPK-COMMS-002: one reminder a day before the deadline, and none before that', async () => {
    const parent = await adult(t);
    const reserved = (await reserve(t, parent.header, await held(t, parent, await offering(t))))
      .body as BasketBody;
    const { id, code } = reserved.deskReservation!;
    t.clock.set(new Date('2026-11-03T04:59:00Z'));
    await drain(t);
    expect(await noticesAbout(t, id)).toHaveLength(1);
    t.clock.set(new Date('2026-11-03T05:00:00Z'));
    await drain(t);
    const notices = await noticesAbout(t, id);
    expect(notices).toHaveLength(2);
    expect(notices[1]).toMatchObject({
      kind: 'payment_attention',
      person_id: parent.personId,
      title: expect.stringMatching(/^Not paid yet: /),
    });
    expect(notices[1]?.body).toContain('is kept until Tue, Nov 3, 9:00 PM');
    expect(notices[1]?.body).toContain(`with the code ${code.slice(0, 3)}-${code.slice(3)}`);
    // Once: not again as the deadline comes nearer, and not for a replayed event.
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', available_at: t.clock.now(), dispatched_at: null })
      .where('event_type', '=', 'enrollment.desk_payment_due_soon')
      .where('aggregate_id', '=', id)
      .execute();
    t.clock.set(new Date('2026-11-04T03:00:00Z'));
    await drain(t);
    expect(await noticesAbout(t, id)).toHaveLength(2);
    t.clock.set(new Date('2026-11-02T15:00:00Z'));
  });

  it('SPK-REG-006: a place that was given up is not reminded about', async () => {
    const parent = await adult(t);
    const reserved = (await reserve(t, parent.header, await held(t, parent, await offering(t))))
      .body as BasketBody;
    const released = await post(t, `/v1/baskets/${reserved.id}/release`, parent.header, {
      reason: 'changed_plans',
      expectedRevision: reserved.revision,
    });
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    t.clock.set(new Date('2026-11-04T04:00:00Z'));
    await drain(t);
    const titles = (await noticesAbout(t, reserved.deskReservation!.id)).map((n) => n.title);
    expect(titles.filter((title) => title.startsWith('Not paid yet'))).toEqual([]);
    t.clock.set(new Date('2026-11-02T15:00:00Z'));
  });

  it('SPK-REG-006: a reminder already on its way is not sent once the place no longer waits for its money', async () => {
    const parent = await adult(t);
    const reserved = (await reserve(t, parent.header, await held(t, parent, await offering(t))))
      .body as BasketBody;
    const { id } = reserved.deskReservation!;
    await drain(t);
    await t.app
      .get(UnitOfWork)
      .run(({ trx }) =>
        t.app.get(DeskReservationStore).remindIfWaiting(trx, t.organizationId, id, null),
      );
    const queued = await t.db
      .selectFrom('outbox_events')
      .select('status')
      .where('event_type', '=', 'enrollment.desk_payment_due_soon')
      .where('aggregate_id', '=', id)
      .execute();
    expect(queued).toEqual([{ status: 'pending' }]);
    // Settled before the notice is written.
    const released = await post(t, `/v1/baskets/${reserved.id}/release`, parent.header, {
      reason: 'changed_plans',
      expectedRevision: reserved.revision,
    });
    expect(released.status, JSON.stringify(released.body)).toBe(200);
    await drain(t);
    expect((await noticesAbout(t, id)).map((n) => n.title)).toEqual([
      expect.stringMatching(/^Reserved: /),
    ]);
  });

  it('SPK-REG-006: a family that gives the place up frees it and gets no notice about its own act; staff releasing it does tell them', async () => {
    const parent = await adult(t);
    const setup = await offering(t);
    const first = (await reserve(t, parent.header, await held(t, parent, setup)))
      .body as BasketBody;
    const released = await post(t, `/v1/baskets/${first.id}/release`, parent.header, {
      reason: 'changed_plans',
      expectedRevision: first.revision,
    });
    expect(released.status).toBe(200);
    expect((released.body as BasketBody).deskReservation).toMatchObject({ status: 'released' });
    await drain(t);
    expect(
      (await noticesAbout(t, first.deskReservation!.id)).filter(
        (n) => n.kind === 'registration_outcome',
      ),
    ).toEqual([]);

    const second = (await reserve(t, parent.header, await held(t, parent, setup)))
      .body as BasketBody;
    const byDesk = await post(t, `/v1/baskets/${second.id}/release`, desk.header, {
      reason: 'duplicate registration',
    });
    expect(byDesk.status).toBe(200);
    await drain(t);
    const told = await noticesAbout(t, second.deskReservation!.id);
    expect(told.map((n) => n.kind)).toEqual(['payment_attention', 'registration_outcome']);
    expect(told[1]?.body).toContain('The front desk released the place');
  });

  it('SPK-REG-006: the deadline follows the first session and the recorded opening hours', async () => {
    const parent = await adult(t);
    const setup = await offering(t);
    // First session on Tuesday at 17:00 facility time: 24 hours before it is Monday 17:00.
    await createOfferingSessionFixture(t, {
      offeringId: setup.offeringId,
      scheduledStart: new Date('2026-11-04T01:00:00Z'),
      scheduledEnd: new Date('2026-11-04T02:00:00Z'),
    });
    const basket = await held(t, parent, setup);
    const option = await t.http.get(`/v1/baskets/${basket.id}/desk-reservation`).set(parent.header);
    expect(option.body.payBy).toBe('2026-11-03T01:00:00.000Z');

    const other = await enrollmentTestApp();
    try {
      await seedOperatingHours(other.db, {
        organizationId: other.organizationId,
        facilityId: other.facilityId,
        closesAt: '19:30',
      });
      const family = await adult(other);
      const later = await held(other, family, await offering(other));
      const terms = await other.http
        .get(`/v1/baskets/${later.id}/desk-reservation`)
        .set(family.header);
      expect(terms.body.payBy).toBe('2026-11-04T03:30:00.000Z');
    } finally {
      await other.close();
    }
  });

  it('SPK-REG-006: refuses a second reservation, a basket that owes nothing and one that is not held', async () => {
    const parent = await adult(t);
    const setup = await offering(t);
    const reserved = (await reserve(t, parent.header, await held(t, parent, setup)))
      .body as BasketBody;
    const again = await reserve(t, parent.header, reserved);
    expect(again.status).toBe(409);
    expect(again.body.details).toMatchObject({
      code: 'ALREADY_RESERVED',
      reservation: { code: reserved.deskReservation!.code },
    });

    const free = await held(t, parent, await offering(t, { basePriceMinor: 0 }));
    const nothing = await reserve(t, parent.header, free);
    expect(nothing.status).toBe(409);
    expect(nothing.body.details).toMatchObject({ refusal: 'nothing_due' });

    const lapsed = await held(t, parent, setup);
    t.clock.advance(11 * 60_000);
    const late = await reserve(t, parent.header, lapsed);
    expect(late.status).toBe(409);
    expect(late.body.details).toMatchObject({ refusal: 'not_held' });
    t.clock.set(new Date('2026-11-02T15:00:00Z'));
  });

  it('§4.10, §4.14: another household cannot reserve or read the terms, and a customer cannot read the desk list', async () => {
    const parent = await adult(t);
    const stranger = await adult(t);
    const basket = await held(t, parent, await offering(t));
    expect((await reserve(t, stranger.header, basket)).status).toBe(404);
    expect(
      (await t.http.get(`/v1/baskets/${basket.id}/desk-reservation`).set(stranger.header)).status,
    ).toBe(404);
    expect((await t.http.get('/v1/desk-reservations').set(parent.header)).status).toBe(403);
    const coach = await staff(t, ['coach']);
    expect((await t.http.get('/v1/desk-reservations').set(coach.header)).status).toBe(403);
  });

  it('SPK-PAY-012: the desk finds a waiting family by name or by code, soonest deadline first', async () => {
    const own = await enrollmentTestApp();
    try {
      const front = await staff(own, ['front_desk']);
      const setup = await offering(own);
      const later = await offering(own);
      await createOfferingSessionFixture(own, {
        offeringId: setup.offeringId,
        scheduledStart: new Date('2026-11-04T01:00:00Z'),
        scheduledEnd: new Date('2026-11-04T02:00:00Z'),
      });
      const rivera = await adult(own);
      await own.db
        .updateTable('persons')
        .set({ given_name: 'Lucía', family_name: 'Rivera' })
        .where('id', '=', rivera.personId)
        .execute();
      const chen = await adult(own);
      await own.db
        .updateTable('persons')
        .set({ given_name: 'Wei', family_name: 'Chen' })
        .where('id', '=', chen.personId)
        .execute();
      const second = (await reserve(own, chen.header, await held(own, chen, later)))
        .body as BasketBody;
      const first = (await reserve(own, rivera.header, await held(own, rivera, setup)))
        .body as BasketBody;
      // A place held but not reserved is not on the desk's list.
      await held(own, chen, later);

      const all = await own.http.get('/v1/desk-reservations').set(front.header);
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(all.body.waitingCount).toBe(2);
      expect(all.body.items.map((i: { basketId: string }) => i.basketId)).toEqual([
        first.id,
        second.id,
      ]);
      expect(all.body.items[0]).toMatchObject({
        code: first.deskReservation!.code,
        basketStatus: 'held',
        payer: { personId: rivera.personId, displayName: 'Lucía Rivera' },
        subtotalMinor: 15_000,
        currency: 'USD',
        participants: [{ offeringId: setup.offeringId }],
      });

      const search = async (q: string) =>
        (await own.http.get('/v1/desk-reservations').query({ q }).set(front.header)).body.items.map(
          (i: { basketId: string }) => i.basketId,
        );
      expect(await search('lucia riv')).toEqual([first.id]);
      const code = second.deskReservation!.code;
      expect(await search(`${code.slice(0, 3).toLowerCase()}-${code.slice(3)}`)).toEqual([
        second.id,
      ]);
      expect(await search('nobody here')).toEqual([]);

      const page = await own.http
        .get('/v1/desk-reservations')
        .query({ limit: 1 })
        .set(front.header);
      expect(page.body.items).toHaveLength(1);
      const next = await own.http
        .get('/v1/desk-reservations')
        .query({ limit: 1, cursor: page.body.nextCursor })
        .set(front.header);
      expect(next.body.items.map((i: { basketId: string }) => i.basketId)).toEqual([second.id]);
      expect(next.body.nextCursor).toBeNull();
    } finally {
      await own.close();
    }
  });

  it('§4.3: a desk scoped to another facility sees none of this facility’s families', async () => {
    const parent = await adult(t);
    const reserved = (await reserve(t, parent.header, await held(t, parent, await offering(t))))
      .body as BasketBody;
    const elsewhereId = newId();
    await t.db
      .insertInto('facilities')
      .values({
        id: elsewhereId,
        organization_id: t.organizationId,
        slug: `annex-${elsewhereId.slice(-6)}`,
        name: 'Annex',
        timezone: 'America/Los_Angeles',
      })
      .execute();
    const member = await createStaffMemberFixture(t, {
      roles: ['front_desk'],
      facilityIds: [elsewhereId],
    });
    const header = await authHeaderForPerson(t, member.personId);
    const scoped = await t.http.get('/v1/desk-reservations').set(header);
    expect(scoped.status, JSON.stringify(scoped.body)).toBe(200);
    expect(scoped.body).toEqual({ items: [], nextCursor: null, waitingCount: 0 });
    const asked = await t.http
      .get('/v1/desk-reservations')
      .query({ facilityId: t.facilityId, q: reserved.deskReservation!.code })
      .set(header);
    expect(asked.status).toBe(403);
  });
});

describe('SPK-REG-006, §4.14: one account cannot keep many places without paying', () => {
  it('refuses the place over the limit, names the unpaid baskets, and frees it on release', async () => {
    const t = await enrollmentTestApp({
      env: { ENROLLMENT_MAX_UNPAID_PLACES: '3', ENROLLMENT_DESK_MAX_PLACES: '2' },
    });
    try {
      const parent = await adult(t);
      const setup = await offering(t);
      const one = await held(t, parent, setup, 2);
      const two = await held(t, parent, setup);
      await expect(held(t, parent, setup)).rejects.toThrow(/UNPAID_PLACES_LIMIT/);

      // Reserved places have their own, smaller limit.
      expect((await reserve(t, parent.header, one)).status).toBe(200);
      const over = await reserve(t, parent.header, two);
      expect(over.status).toBe(409);
      expect(over.body.details).toMatchObject({
        code: 'UNPAID_PLACES_LIMIT',
        limit: 2,
        unpaid: 2,
        basketIds: [one.id],
      });
      const option = await t.http.get(`/v1/baskets/${two.id}/desk-reservation`).set(parent.header);
      expect(option.body).toMatchObject({ available: false, refusal: 'too_many_unpaid' });

      const released = await post(t, `/v1/baskets/${one.id}/release`, parent.header, {
        reason: 'changed_plans',
      });
      expect(released.status).toBe(200);
      expect((await reserve(t, parent.header, two)).status).toBe(200);
      await held(t, parent, setup);

      // What the desk holds for a family is not limited.
      const desk = await staff(t, ['front_desk']);
      const assisted = await held(t, parent, setup, 4, desk.header);
      expect((await reserve(t, desk.header, assisted)).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('SPK-REG-006: a hold that ran out no longer counts, even before the worker released it', async () => {
    const t = await enrollmentTestApp({
      env: { ENROLLMENT_MAX_UNPAID_PLACES: '1', ENROLLMENT_DESK_MAX_PLACES: '1' },
    });
    try {
      const parent = await adult(t);
      const setup = await offering(t);
      const first = await held(t, parent, setup);
      await expect(held(t, parent, setup)).rejects.toThrow(/UNPAID_PLACES_LIMIT/);
      t.clock.set(new Date(Date.parse(first.holdExpiresAt as string) + 1_000));
      const second = await held(t, parent, setup);
      expect(second.status).toBe('held');
      expect((await reserve(t, parent.header, second)).status).toBe(200);
    } finally {
      await t.close();
    }
  });

  it('two concurrent holds of one account cannot pass the limit together', async () => {
    const t = await enrollmentTestApp({ env: { ENROLLMENT_MAX_UNPAID_PLACES: '1' } });
    try {
      const parent = await adult(t);
      const setup = await offering(t);
      const baskets = [];
      for (let i = 0; i < 2; i += 1) {
        const participantPersonId = await child(t, [parent]);
        await acknowledge(t, setup, participantPersonId, parent.personId);
        baskets.push(
          await basketWith(t, parent, [{ participantPersonId, offeringId: setup.offeringId }]),
        );
      }
      const results = await Promise.all(
        baskets.map((b) => post(t, `/v1/baskets/${b.id}/hold`, parent.header, {})),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    } finally {
      await t.close();
    }
  });

  it('SPK-REG-006: an owner can turn reservations without payment off; the app also learns that no card can be charged', async () => {
    const t = await enrollmentTestApp({
      env: { ENROLLMENT_DESK_RESERVATIONS: 'off', PAYMENT_PROVIDER: 'none' },
    });
    try {
      const parent = await adult(t);
      const basket = await held(t, parent, await offering(t));
      const option = await t.http
        .get(`/v1/baskets/${basket.id}/desk-reservation`)
        .set(parent.header);
      expect(option.body).toMatchObject({
        available: false,
        refusal: 'turned_off',
        cardPaymentAvailable: false,
      });
      expect((await reserve(t, parent.header, basket)).status).toBe(409);
    } finally {
      await t.close();
    }
  });
});

describe('0534 desk_reservations: the database refuses', () => {
  let t: TestApp;
  let row: { id: string; organization_id: string; basket_id: string; code: string };

  beforeAll(async () => {
    t = await enrollmentTestApp();
    const parent = await adult(t);
    const reserved = (await reserve(t, parent.header, await held(t, parent, await offering(t))))
      .body as BasketBody;
    row = await t.db
      .selectFrom('desk_reservations')
      .select(['id', 'organization_id', 'basket_id', 'code'])
      .where('id', '=', reserved.deskReservation!.id)
      .executeTakeFirstOrThrow();
  });
  afterAll(async () => {
    await t.close();
  });

  const values = (overrides: Record<string, unknown> = {}) => ({
    id: newId(),
    organization_id: t.organizationId,
    basket_id: row.basket_id,
    facility_id: t.facilityId,
    code: 'ABC234',
    reserved_at: new Date('2026-11-02T15:00:00Z'),
    pay_by: new Date('2026-11-03T15:00:00Z'),
    reserved_by: JSON.stringify({ kind: 'system' }),
    reserved_by_person_id: null,
    closed_at: null,
    closed_by: null,
    close_reason: null,
    ...overrides,
  });

  it('a second live reservation of a basket, and a live code used twice', async () => {
    expect(await rejectsWith(t.db.insertInto('desk_reservations').values(values()).execute())).toBe(
      '23505',
    );
    const parent = await adult(t);
    const other = await held(t, parent, await offering(t));
    expect(
      await rejectsWith(
        t.db
          .insertInto('desk_reservations')
          .values(values({ basket_id: other.id, code: row.code }))
          .execute(),
      ),
    ).toBe('23505');
  });

  it('a deadline that is not after the reservation, an unreadable code and an unknown basket', async () => {
    const parent = await adult(t);
    const other = await held(t, parent, await offering(t));
    for (const bad of [
      { pay_by: new Date('2026-11-02T15:00:00Z') },
      { code: 'O0I1L-' },
      { status: 'paid' },
    ]) {
      expect(
        await rejectsWith(
          t.db
            .insertInto('desk_reservations')
            .values(values({ basket_id: other.id, ...bad }) as never)
            .execute(),
        ),
        JSON.stringify(bad),
      ).toBe('23514');
    }
    expect(
      await rejectsWith(
        t.db
          .insertInto('desk_reservations')
          .values(values({ basket_id: newId() }))
          .execute(),
      ),
    ).toBe('23503');
  });

  it('changing the promised deadline or code, reopening an ended one, and deleting it', async () => {
    const update = (set: Record<string, unknown>) =>
      rejectsWith(
        t.db
          .updateTable('desk_reservations')
          .set(set as never)
          .where('id', '=', row.id)
          .execute(),
      );
    expect(await update({ pay_by: new Date('2026-12-01T00:00:00Z') })).toBe('23514');
    expect(await update({ code: 'ZZZ999' })).toBe('23514');
    expect(
      await rejectsWith(t.db.deleteFrom('desk_reservations').where('id', '=', row.id).execute()),
    ).toBe('23514');
    await t.db
      .updateTable('desk_reservations')
      .set({ status: 'released', closed_at: new Date('2026-11-02T16:00:00Z'), closed_by: 'staff' })
      .where('id', '=', row.id)
      .execute();
    expect(await update({ status: 'waiting', closed_at: null, closed_by: null })).toBe('23514');
  });
});
