import { systemPrincipal, type FinancialConsequence } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import { createOfferingSessionFixture } from '../../catalog';
import { EnrollmentModule } from '../enrollment.module';
import {
  ENROLLMENT_PORT,
  FINANCE_POLICY_IMPL,
  type EnrollmentPort,
  type FinancePolicyPort,
} from '../enrollment.ports';
import { cancellationMoney, transferMoney } from '../services/enrollment-notices';
import {
  CLOCK_START,
  acknowledge,
  adult,
  basketWith,
  child,
  drain,
  offering,
  post,
  staff,
  type Actor,
} from './support';

/** A full refund on cancellation, a credit for a cheaper place (stands in for DEC-009). */
const refundPolicy: FinancePolicyPort = {
  transferConsequence: async (_organizationId, input) => {
    const diff = (input.toPrice?.amountMinor ?? 0) - (input.fromPrice?.amountMinor ?? 0);
    return {
      kind: diff > 0 ? 'charge' : diff < 0 ? 'credit' : 'none',
      amountMinor: diff === 0 ? null : Math.abs(diff),
      currency: diff === 0 ? null : 'USD',
      explanation: 'The price difference between the offerings.',
      policyVersionId: null,
    };
  },
  cancellationConsequence: async (_organizationId, input) => ({
    kind: 'refund',
    amountMinor: input.price?.amountMinor ?? 0,
    currency: 'USD',
    explanation: 'A full refund before the offering starts.',
    policyVersionId: null,
  }),
};

const STAFF_REASON = 'Father shouted at the coach';

/**
 * SPK-COMMS-002 "Cancellation", SPK-REG-010: a registration that ends or moves is told to the
 * family, whoever did it, once, in plain words.
 */
describe('a canceled or moved registration is announced to its family (SPK-COMMS-002, SPK-REG-010)', () => {
  let t: TestApp;
  let desk: Actor;
  let parent: Actor;
  let coGuardian: Actor;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [EnrollmentModule],
      principalResolver: 'module',
      clockStart: CLOCK_START,
      providers: [{ provide: FINANCE_POLICY_IMPL, useValue: refundPolicy }],
    });
    desk = await staff(t, ['front_desk']);
    parent = await adult(t);
    coGuardian = await adult(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function place(options: { confirm?: boolean } = {}) {
    const setup = await offering(t, { basePriceMinor: 12_500 });
    const kid = await child(t, [parent, coGuardian]);
    await acknowledge(t, setup, kid, parent.personId);
    const basket = await basketWith(t, parent, [
      { participantPersonId: kid, offeringId: setup.offeringId },
    ]);
    const held = await post(t, `/v1/baskets/${basket.id}/hold`, parent.header, {});
    const enrollmentId = held.body.lines[0].enrollmentId as string;
    if (options.confirm !== false) {
      await t.app.get(UnitOfWork).run(({ trx }) =>
        t.app
          .get<EnrollmentPort>(ENROLLMENT_PORT)
          .confirmEnrollment(trx, t.organizationId, enrollmentId, {
            orderRef: `order-${enrollmentId}`,
            actor: systemPrincipal(t.organizationId, 'finance.checkout'),
            correlationId: null,
          }),
      );
    }
    await drain(t);
    const name = (
      await t.db
        .selectFrom('offerings')
        .select('name')
        .where('id', '=', setup.offeringId)
        .executeTakeFirstOrThrow()
    ).name;
    return { kid, enrollmentId, basketId: basket.id as string, offeringId: setup.offeringId, name };
  }

  const noticesOf = (kid: string) =>
    t.db
      .selectFrom('notifications')
      .select(['id', 'kind', 'title', 'body', 'protected', 'subject_id', 'source_event_id'])
      .where('organization_id', '=', t.organizationId)
      .where((eb) => eb(eb.cast<string>('audience', 'text'), 'like', `%${kid}%`))
      .where('title', 'not like', 'Registration confirmed%')
      .execute();

  const recipients = async (notificationId: string) =>
    (
      await t.db
        .selectFrom('notification_recipients')
        .select('person_id')
        .where('notification_id', '=', notificationId)
        .execute()
    )
      .map((r) => r.person_id)
      .sort();

  const cancel = (enrollmentId: string, by: Actor, revision = 2) =>
    post(t, `/v1/enrollments/${enrollmentId}/cancel`, by.header, {
      reason: by === desk ? STAFF_REASON : 'We move away',
      expectedRevision: revision,
      acceptedConsequence: { kind: 'refund', amountMinor: 12_500, currency: 'USD' },
    });

  async function replay(eventId: string) {
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', available_at: t.clock.now(), dispatched_at: null })
      .where('id', '=', eventId)
      .execute();
    await drain(t);
  }

  it('SPK-COMMS-002: the desk cancels a paid place: the guardians hear once that it is off and what happens to the money, without the staff reason or the amount', async () => {
    const { kid, enrollmentId, name } = await place();
    const res = await cancel(enrollmentId, desk);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    await drain(t);
    const notices = await noticesOf(kid);
    expect(notices).toHaveLength(1);
    const notice = notices[0] as (typeof notices)[number];
    expect(notice).toMatchObject({
      kind: 'cancellation',
      protected: true,
      subject_id: enrollmentId,
      title: `Registration canceled: ${name}`,
      body: `The registration for ${name} is canceled, and the place was given back. A refund is due to the person who paid, who gets a message when it is made. If you did not expect this, contact the front desk.`,
    });
    expect(notice.body).not.toContain(STAFF_REASON);
    expect(await recipients(notice.id)).toEqual([parent.personId, coGuardian.personId].sort());

    await replay(notice.source_event_id as string);
    expect(await noticesOf(kid)).toHaveLength(1);
  });

  it('SPK-COMMS-002: a family that cancels gets the same message as a confirmation', async () => {
    const { kid, enrollmentId, name } = await place();
    expect((await cancel(enrollmentId, parent)).status).toBe(200);
    await drain(t);
    expect((await noticesOf(kid)).map((n) => n.title)).toEqual([`Registration canceled: ${name}`]);
  });

  it('SPK-REG-010: a move to another activity is one message, from where to where and when it starts, not a cancellation as well', async () => {
    const { kid, enrollmentId, name } = await place();
    const to = await offering(t, { basePriceMinor: 10_000 });
    await acknowledge(t, to, kid, parent.personId);
    await createOfferingSessionFixture(t, {
      offeringId: to.offeringId,
      scheduledStart: new Date('2027-01-16T18:00:00Z'),
      scheduledEnd: new Date('2027-01-16T19:00:00Z'),
    });
    const { name: target } = await t.db
      .selectFrom('offerings')
      .select('name')
      .where('id', '=', to.offeringId)
      .executeTakeFirstOrThrow();
    const moved = await post(t, `/v1/enrollments/${enrollmentId}/transfer`, parent.header, {
      targetOfferingId: to.offeringId,
      expectedRevision: 2,
      commit: true,
      acceptedConsequence: { kind: 'credit', amountMinor: 2_500, currency: 'USD' },
    });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
    await drain(t);
    const notices = await noticesOf(kid);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'registration_outcome',
      title: `Registration moved to ${target}`,
      body: `The registration moved from ${name} to ${target}. The next session is on Saturday, January 16 at 10:00 AM PST. The new place costs less; the person who paid is due a credit.`,
    });
    await replay(notices[0]?.source_event_id as string);
    expect(await noticesOf(kid)).toHaveLength(1);
  });

  it('SPK-COMMS-002: a held place that was let go before it was paid is announced to nobody', async () => {
    const { kid, basketId } = await place({ confirm: false });
    const released = await post(t, `/v1/baskets/${basketId}/release`, parent.header, {
      reason: 'Changed our mind',
    });
    expect(released.status, JSON.stringify(released.body)).toBeLessThan(300);
    await drain(t);
    expect(await noticesOf(kid)).toEqual([]);
  });

  it('§4.7 invariant 12: every recorded consequence has honest words, and nothing says money has moved', () => {
    const of = (kind: FinancialConsequence['kind'], amountMinor: number | null = 500) => ({
      kind,
      amountMinor,
      currency: 'USD',
      explanation: 'internal',
      policyVersionId: null,
    });
    expect(cancellationMoney(of('none', 0))).toBeNull();
    expect(cancellationMoney(of('refund', 0))).toBe(
      'Under the cancellation terms, no money is returned.',
    );
    expect(cancellationMoney(of('credit', 0))).toBe(
      'Under the cancellation terms, no money is returned.',
    );
    for (const kind of ['refund', 'credit', 'charge', 'review_required'] as const) {
      for (const text of [cancellationMoney(of(kind)), transferMoney(of(kind))]) {
        expect(text).toBeTruthy();
        expect(text).not.toMatch(/internal|DEC-|\$|was refunded|has been/);
      }
    }
    expect(transferMoney(of('none', 0))).toBeNull();
  });
});
