import { newId, PaymentDisputeMachine, type PaymentDisputeState } from '@sportspark/contracts';
import { json, pgConstraintName, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createCapturedPaymentFixture } from '../testing/finance-fixtures';
import { adult, financeTestApp, type Actor } from './support';

const RESTRICT = '23001';
const CHECK = '23514';
const UNIQUE = '23505';
const FOREIGN_KEY = '23503';
const NOW = new Date('2026-11-02T15:00:00Z');

/** What the database answered to a statement it must refuse: SQLSTATE and constraint name. */
async function refusal(promise: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await promise;
  } catch (error) {
    return { code: pgErrorCode(error), constraint: pgConstraintName(error) };
  }
  throw new Error('expected the database to reject the statement');
}

/** What the database itself guarantees about card payments and disputes (0618, 0619). */
describe('card payments and disputes: database guarantees (migrations 0618, 0619)', () => {
  let t: TestApp;
  let payer: Actor;
  let counter = 0;
  const reference = (kind: string) => {
    counter += 1;
    return `${kind}_${String(counter).padStart(4, '0')}`;
  };

  beforeAll(async () => {
    t = await financeTestApp();
    payer = await adult(t);
  });
  afterAll(async () => {
    await t?.close();
  });

  async function anotherOrganization(): Promise<string> {
    const id = newId();
    await t.db
      .insertInto('organizations')
      .values({ id, slug: `other-${id}`, name: 'Other' })
      .execute();
    return id;
  }
  const captured = (amountMinor = 5_000) =>
    createCapturedPaymentFixture(t, { payerPersonId: payer.personId, amountMinor });

  function dispute(
    paymentAttemptId: string,
    overrides: Record<string, unknown> = {},
  ): Promise<{ id: string }> {
    return t.db
      .insertInto('payment_disputes')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        payment_attempt_id: paymentAttemptId,
        provider: 'fake-payments',
        provider_reference: reference('fd'),
        status: 'needs_response',
        amount_minor: 5_000,
        currency: 'USD',
        reason: 'fraudulent',
        reply_by: null,
        opened_at: NOW,
        resolved_at: null,
        ...overrides,
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
  }

  function movement(disputeId: string, overrides: Record<string, unknown> = {}) {
    return t.db
      .insertInto('payment_dispute_movements')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        dispute_id: disputeId,
        kind: 'provider',
        provider: 'fake-payments',
        provider_reference: reference('fdm'),
        amount_minor: -5_000,
        fee_minor: 1_500,
        currency: 'USD',
        recorded_at: NOW,
        ...overrides,
      } as never)
      .execute();
  }

  function refund(paymentAttemptId: string, amountMinor = 100) {
    return t.db
      .insertInto('refund_attempts')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        payment_attempt_id: paymentAttemptId,
        reason: 'Test',
        amount_minor: amountMinor,
        currency: 'USD',
        provider: 'fake-payments',
        provider_reference: null,
        status: 'requested',
        requested_by: json({ kind: 'system', actorLabel: 'schema-test' }),
      } as never)
      .execute();
  }

  describe('§4.7: the payment behind a card page and its fee', () => {
    it('one payment at the provider belongs to one attempt, and never changes once known', async () => {
      const first = await captured();
      const second = await captured();
      const charge = reference('pi');
      const name = (id: string, value: string | null) =>
        t.db
          .updateTable('payment_attempts')
          .set({ charge_reference: value })
          .where('id', '=', id)
          .execute();
      await name(first.paymentAttemptId, charge);
      expect(await refusal(name(second.paymentAttemptId, charge))).toEqual({
        code: UNIQUE,
        constraint: 'payment_attempts_charge_reference_key',
      });
      for (const value of [reference('pi'), null]) {
        expect(await refusal(name(first.paymentAttemptId, value))).toEqual({
          code: CHECK,
          constraint: 'payment_attempts_charge_reference_immutable',
        });
      }
      await name(first.paymentAttemptId, charge); // the same value again is no change
    });

    it('SPK-PAY-011: a processor fee is recorded once: on the attempt, and as one row of its own', async () => {
      const { paymentAttemptId } = await captured();
      expect(
        await refusal(
          t.db
            .updateTable('payment_attempts')
            .set({ processor_fee_minor: 99 })
            .where('id', '=', paymentAttemptId)
            .execute(),
        ),
      ).toEqual({ code: CHECK, constraint: 'payment_attempts_fee_recorded_once' });
      const row = (overrides: Record<string, unknown> = {}) =>
        t.db
          .insertInto('payment_processor_fees')
          .values({
            id: newId(),
            organization_id: t.organizationId,
            payment_attempt_id: paymentAttemptId,
            amount_minor: 120,
            currency: 'USD',
            evidence_source: 'webhook',
            recorded_at: NOW,
            ...overrides,
          } as never)
          .execute();
      expect((await refusal(row({ amount_minor: -1 }))).code).toBe(CHECK);
      expect((await refusal(row({ currency: 'CAD' }))).code).toBe(FOREIGN_KEY);
      expect((await refusal(row({ evidence_source: 'staff' }))).code).toBe(CHECK);
      await row();
      expect(await refusal(row())).toEqual({
        code: UNIQUE,
        constraint: 'payment_processor_fees_payment_attempt_id_key',
      });
      const change = t.db.updateTable('payment_processor_fees').set({ amount_minor: 1 }).execute();
      expect((await refusal(change)).code).toBe(RESTRICT);
      expect((await refusal(t.db.deleteFrom('payment_processor_fees').execute())).code).toBe(
        RESTRICT,
      );
    });
  });

  describe('SPK-PAY-017: whose cards they are at the provider', () => {
    it('one customer record per person and provider, never shared, never changed, never of another organization', async () => {
      const other = await adult(t);
      const row = (overrides: Record<string, unknown> = {}) =>
        t.db
          .insertInto('payment_provider_customers')
          .values({
            id: newId(),
            organization_id: t.organizationId,
            person_id: payer.personId,
            provider: 'fake-payments',
            customer_ref: 'cus_schema_1',
            ...overrides,
          } as never)
          .execute();
      await row();
      expect((await refusal(row({ customer_ref: 'cus_schema_2' }))).code).toBe(UNIQUE);
      expect((await refusal(row({ person_id: other.personId }))).code).toBe(UNIQUE);
      const elsewhere = await anotherOrganization();
      expect(
        (await refusal(row({ organization_id: elsewhere, customer_ref: 'cus_schema_3' }))).code,
      ).toBe(FOREIGN_KEY);
      const change = t.db
        .updateTable('payment_provider_customers')
        .set({ customer_ref: 'cus_other' })
        .execute();
      expect((await refusal(change)).code).toBe(RESTRICT);
    });

    it('one page belongs to one set-up, and is kept as it was', async () => {
      const page = (overrides: Record<string, unknown> = {}) =>
        t.db
          .insertInto('payment_method_setup_pages')
          .values({
            payment_method_id: newId(),
            organization_id: t.organizationId,
            person_id: payer.personId,
            provider: 'fake-payments',
            provider_reference: 'fps_schema_1',
            opened_at: NOW,
            ...overrides,
          } as never)
          .execute();
      await page();
      expect((await refusal(page())).code).toBe(UNIQUE);
      expect((await refusal(t.db.deleteFrom('payment_method_setup_pages').execute())).code).toBe(
        RESTRICT,
      );
    });
  });

  describe('SPK-PAY-008/010/011: disputes', () => {
    it('one record per provider dispute, about a payment of the same organization and currency', async () => {
      const { paymentAttemptId } = await captured();
      const { id } = await dispute(paymentAttemptId, { provider_reference: 'fd_one' });
      expect(
        (await refusal(dispute(paymentAttemptId, { provider_reference: 'fd_one' }))).code,
      ).toBe(UNIQUE);
      expect((await refusal(dispute(paymentAttemptId, { currency: 'CAD' }))).code).toBe(
        FOREIGN_KEY,
      );
      const elsewhere = await anotherOrganization();
      expect((await refusal(dispute(paymentAttemptId, { organization_id: elsewhere }))).code).toBe(
        FOREIGN_KEY,
      );
      expect(
        await refusal(dispute(paymentAttemptId, { status: 'won', resolved_at: null })),
      ).toEqual({ code: CHECK, constraint: 'payment_disputes_resolved_fact' });
      expect(
        await refusal(
          t.db
            .updateTable('payment_disputes')
            .set({ provider_reference: 'fd_two' })
            .where('id', '=', id)
            .execute(),
        ),
      ).toEqual({ code: CHECK, constraint: 'payment_disputes_basis_immutable' });
      expect((await refusal(t.db.deleteFrom('payment_disputes').execute())).code).toBe(RESTRICT);
    });

    it('§4.6: the database allows exactly the moves of PaymentDisputeMachine', async () => {
      const states: readonly PaymentDisputeState[] = PaymentDisputeMachine.states;
      const decided = new Set<string>(['won', 'lost', 'closed']);
      const { paymentAttemptId } = await captured();
      for (const from of states) {
        const allowed = new Set<string>(
          PaymentDisputeMachine.eventsFrom(from).map((e) => PaymentDisputeMachine.next(from, e)),
        );
        for (const to of states) {
          if (to === from) continue;
          const { id } = await dispute(paymentAttemptId, {
            status: from,
            resolved_at: decided.has(from) ? NOW : null,
          });
          const moved = t.db
            .updateTable('payment_disputes')
            .set({ status: to, resolved_at: decided.has(to) ? NOW : null })
            .where('id', '=', id)
            .execute();
          if (allowed.has(to)) await moved;
          else {
            expect(await refusal(moved), `${from} -> ${to}`).toEqual({
              code: CHECK,
              constraint: 'payment_disputes_machine',
            });
          }
        }
      }
    });

    it('SPK-PAY-010: each movement of money is booked once and never changed', async () => {
      const { paymentAttemptId } = await captured();
      const { id } = await dispute(paymentAttemptId);
      await movement(id, { provider_reference: 'txn_schema_1' });
      expect((await refusal(movement(id, { provider_reference: 'txn_schema_1' }))).code).toBe(
        UNIQUE,
      );
      expect((await refusal(movement(id, { amount_minor: 0, fee_minor: 0 }))).constraint).toBe(
        'payment_dispute_movements_money',
      );
      expect((await refusal(movement(id, { provider_reference: null }))).constraint).toBe(
        'payment_dispute_movements_source',
      );
      expect(
        (await refusal(movement(id, { kind: 'loss', provider_reference: null, amount_minor: 5 })))
          .constraint,
      ).toBe('payment_dispute_movements_loss_fee');
      expect((await refusal(movement(id, { currency: 'CAD' }))).code).toBe(FOREIGN_KEY);
      const change = t.db.updateTable('payment_dispute_movements').set({ fee_minor: 1 }).execute();
      expect((await refusal(change)).code).toBe(RESTRICT);
    });

    it('SPK-PAY-008: no refund is written beside an undecided dispute, nor of what a lost one took', async () => {
      const undecided = await captured();
      await dispute(undecided.paymentAttemptId, { status: 'under_review' });
      expect(await refusal(refund(undecided.paymentAttemptId))).toEqual({
        code: CHECK,
        constraint: 'refund_attempts_payment_disputed',
      });
      const lost = await captured();
      await dispute(lost.paymentAttemptId, { status: 'lost', resolved_at: NOW });
      const reserve = (reserved: number) =>
        t.db
          .updateTable('payment_refundables')
          .set({ reserved_minor: reserved })
          .where('payment_attempt_id', '=', lost.paymentAttemptId)
          .execute();
      await reserve(100);
      expect(await refusal(refund(lost.paymentAttemptId))).toEqual({
        code: CHECK,
        constraint: 'refund_attempts_lost_dispute',
      });
      // A partly disputed payment keeps the rest refundable.
      const partly = await captured();
      await dispute(partly.paymentAttemptId, {
        status: 'lost',
        resolved_at: NOW,
        amount_minor: 2_000,
      });
      await refund(partly.paymentAttemptId, 3_000);
      const asked = await captured();
      await dispute(asked.paymentAttemptId, { status: 'inquiry' });
      await refund(asked.paymentAttemptId, 1_000);
    });
  });
});
