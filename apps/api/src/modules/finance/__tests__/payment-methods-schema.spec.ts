import { newId } from '@sportspark/contracts';
import { json, pgConstraintName, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createObligationFixture } from '../testing/finance-fixtures';
import { adult, financeTestApp, type Actor } from './support';

const RESTRICT = '23001';
const CHECK = '23514';
const UNIQUE = '23505';
const FOREIGN_KEY = '23503';
const ACTOR = json({ kind: 'system', actorLabel: 'schema-test' });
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

/**
 * Migration 0698: what the database itself guarantees about saved payment methods (SPK-PAY-017,
 * proposed amendment PA-16), whatever a service does.
 */
describe('saved payment methods: database guarantees (SPK-PAY-017, migration 0698)', () => {
  let t: TestApp;
  let dana: Actor;
  let erin: Actor;

  beforeAll(async () => {
    t = await financeTestApp();
    dana = await adult(t);
    erin = await adult(t);
  });
  afterAll(async () => {
    await t.close();
  });

  let counter = 0;
  const reference = () => {
    counter += 1;
    return `pmv_test_${String(counter).padStart(4, '0')}_abcdef`;
  };

  /** An active saved method written directly (fixtures are never gated). */
  async function method(
    owner: Actor,
    overrides: Record<string, unknown> = {},
  ): Promise<{ id: string; ref: string }> {
    const id = newId();
    const ref = reference();
    await t.db
      .insertInto('payment_methods')
      .values({
        id,
        organization_id: t.organizationId,
        owner_person_id: owner.personId,
        provider: 'fake-payments',
        provider_method_ref: ref,
        brand: 'visa',
        last4: '4242',
        exp_month: 8,
        exp_year: 2028,
        status: 'active',
        is_default: false,
        failure_reason: null,
        unknown_since: null,
        activated_at: NOW,
        removed_at: null,
        provider_removed_at: null,
        created_by: ACTOR,
        ...overrides,
      } as never)
      .execute();
    return { id, ref };
  }

  function attempt(input: {
    payer: Actor;
    obligationId: string;
    paymentMethodId: string | null;
    ref: string;
  }) {
    return t.db
      .insertInto('payment_attempts')
      .values({
        id: newId(),
        organization_id: t.organizationId,
        purpose: 'obligation',
        checkout_id: null,
        order_id: null,
        obligation_id: input.obligationId,
        contribution_request_id: null,
        installment_id: null,
        payer_person_id: input.payer.personId,
        amount_minor: 1_000,
        currency: 'USD',
        provider: 'fake-payments',
        payment_method_ref: input.ref,
        payment_method_id: input.paymentMethodId,
        provider_reference: null,
        status: 'created',
        action_required_payload: null,
        failure_reason: null,
        processor_fee_minor: null,
        evidence_source: null,
        evidence_inbox_event_id: null,
        evidence_sequence: null,
        requested_by: ACTOR,
        requested_by_person_id: null,
        submitted_at: null,
        unknown_since: null,
        resolved_at: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
  }

  it('§4.14: a reference that could hold a card number, digits that are not four, or a malformed expiry are refused', async () => {
    expect(await refusal(method(dana, { provider_method_ref: 'pmv_4242424242424242' }))).toEqual({
      code: CHECK,
      constraint: 'payment_methods_no_card_data',
    });
    expect(await refusal(method(dana, { last4: '424242424242' }))).toEqual({
      code: CHECK,
      constraint: 'payment_methods_last4',
    });
    expect(await refusal(method(dana, { last4: '42' }))).toEqual({
      code: CHECK,
      constraint: 'payment_methods_last4',
    });
    expect(await refusal(method(dana, { brand: 'Visa 4242 4242 4242 4242' }))).toEqual({
      code: CHECK,
      constraint: 'payment_methods_brand',
    });
    expect(await refusal(method(dana, { exp_month: 13 }))).toEqual({
      code: CHECK,
      constraint: 'payment_methods_expiry',
    });
    // An active method always has its reference and display facts; a pending one has neither.
    expect(await refusal(method(dana, { provider_method_ref: null }))).toMatchObject({
      code: CHECK,
      constraint: 'payment_methods_saved_fact',
    });
    expect(await refusal(method(dana, { last4: null }))).toMatchObject({
      code: CHECK,
      constraint: 'payment_methods_display_fact',
    });
  });

  it('SPK-PAY-017: one default per owner; only an active method is the default', async () => {
    const first = await method(dana, { is_default: true });
    expect(await refusal(method(dana, { is_default: true }))).toEqual({
      code: UNIQUE,
      constraint: 'payment_methods_one_default_idx',
    });
    // Another owner has a default of their own.
    await method(erin, { is_default: true });
    expect(
      await refusal(
        t.db
          .updateTable('payment_methods')
          .set({ status: 'removed', removed_at: NOW })
          .where('id', '=', first.id)
          .execute(),
      ),
    ).toEqual({ code: CHECK, constraint: 'payment_methods_default_active' });
  });

  it('SPK-PAY-017: owner, provider, reference and display facts are recorded once; the lifecycle only moves forward; nothing is deleted', async () => {
    const saved = await method(dana);
    const update = (set: Record<string, unknown>) =>
      refusal(
        t.db
          .updateTable('payment_methods')
          .set(set as never)
          .where('id', '=', saved.id)
          .execute(),
      );
    expect(await update({ owner_person_id: erin.personId })).toEqual({
      code: CHECK,
      constraint: 'payment_methods_basis_immutable',
    });
    expect(await update({ provider_method_ref: reference() })).toEqual({
      code: CHECK,
      constraint: 'payment_methods_reference_immutable',
    });
    expect(await update({ last4: '0000' })).toEqual({
      code: CHECK,
      constraint: 'payment_methods_reference_immutable',
    });
    expect(await update({ status: 'pending' })).toMatchObject({ code: CHECK });
    await t.db
      .updateTable('payment_methods')
      .set({ status: 'removed', removed_at: NOW })
      .where('id', '=', saved.id)
      .execute();
    expect(await update({ status: 'active', removed_at: null })).toEqual({
      code: CHECK,
      constraint: 'payment_methods_machine',
    });
    expect(
      await refusal(t.db.deleteFrom('payment_methods').where('id', '=', saved.id).execute()),
    ).toMatchObject({ code: RESTRICT });
  });

  it('SPK-PAY-017: a charge can only name a method its own payer saved, active, by its own reference', async () => {
    const danas = await method(dana);
    const erinsFee = await createObligationFixture(t, {
      debtorPersonId: erin.personId,
      amountMinor: 1_000,
    });
    // Erin's payment naming Dana's method: the composite key has no such (method, owner) pair.
    expect(
      await refusal(
        attempt({ payer: erin, obligationId: erinsFee, paymentMethodId: danas.id, ref: danas.ref }),
      ),
    ).toEqual({ code: FOREIGN_KEY, constraint: 'payment_attempts_saved_method_owner' });
    const danasFee = await createObligationFixture(t, {
      debtorPersonId: dana.personId,
      amountMinor: 1_000,
    });
    // Another reference than the method's own.
    expect(
      await refusal(
        attempt({
          payer: dana,
          obligationId: danasFee,
          paymentMethodId: danas.id,
          ref: 'pm_fake_visa',
        }),
      ),
    ).toEqual({ code: CHECK, constraint: 'payment_attempts_saved_method_active' });
    // A removed method.
    const gone = await method(dana);
    await t.db
      .updateTable('payment_methods')
      .set({ status: 'removed', removed_at: NOW })
      .where('id', '=', gone.id)
      .execute();
    expect(
      await refusal(
        attempt({ payer: dana, obligationId: danasFee, paymentMethodId: gone.id, ref: gone.ref }),
      ),
    ).toEqual({ code: CHECK, constraint: 'payment_attempts_saved_method_active' });
    // The payer's own active method is accepted, and then never changed on the attempt.
    const created = await attempt({
      payer: dana,
      obligationId: danasFee,
      paymentMethodId: danas.id,
      ref: danas.ref,
    });
    const other = await method(dana);
    expect(
      await refusal(
        t.db
          .updateTable('payment_attempts')
          .set({ payment_method_id: other.id })
          .where('id', '=', created.id)
          .execute(),
      ),
    ).toEqual({ code: CHECK, constraint: 'payment_attempts_method_immutable' });
    expect(
      await refusal(
        t.db
          .updateTable('payment_attempts')
          .set({ payment_method_ref: 'pm_fake_visa' })
          .where('id', '=', created.id)
          .execute(),
      ),
    ).toEqual({ code: CHECK, constraint: 'payment_attempts_method_immutable' });
  });
});
