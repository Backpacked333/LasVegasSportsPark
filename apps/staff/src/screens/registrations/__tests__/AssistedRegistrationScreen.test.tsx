/**
 * SCR-S-25 assisted registration (SPK-REG-009, SPK-REG-004, SPK-REG-006, SPK-PAY-001,
 * SPK-PAY-002, SPK-PAY-007, SPK-PAY-012, DEC-009, DEC-019): the customer's own basket, hold,
 * quote and checkout commands, the staff actor kept apart, no guardian signature by staff, cash
 * with evidence, card payment pending, QUOTE_EXPIRED and PAYMENT_OUTCOME_UNKNOWN handled; the
 * offering's registration options (ENR-05) and, after a reload, the basket's checkout reference:
 * its operation, checkout and the order's payment attempts (FIN-04, ENR-06).
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { focusManager } from '@tanstack/react-query';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { chooseFacility } from '../../../features/registration-finance/__tests__/choose-facility';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';
import { expectDecisions, expectNothingUndecided } from '../../../testing/decisions';
import {
  ADULT_ID,
  BASKET_ID,
  ENROLLMENT_ID,
  OFFERING_ID,
  OPERATION_ID,
  ORDER_ID,
  PAYMENT_ID,
  PERSON_ID,
  PROGRAM_ID,
  QUOTE_ID,
  apiError,
  basket,
  checkout,
  credit,
  eligibility,
  hold,
  operation,
  paymentAttempt,
  nameRoutes,
  offering,
  ok,
  order,
  program,
  quote,
} from '../../../features/registration-finance/__tests__/fixtures';

const HELD = basket({ status: 'held', holds: [hold()], holdExpiresAt: '2026-10-24T12:10:00.000Z' });

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...nameRoutes(),
    'GET /baskets/{id}': ok(basket()),
    'GET /programs': ok({ items: [program()], nextCursor: null }),
    'GET /programs/{id}/offerings': ok({ items: [offering()], nextCursor: null }),
    ...extra,
  };
}

describe('SCR-S-25 AssistedRegistrationScreen', () => {
  it('SPK-REG-009: starts an all-or-nothing basket for the named household adult', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes({ 'POST /baskets': ok(basket(), 201) }) });
    render(app.at('/registrations/assisted'));
    await user.type(await screen.findByLabelText(/^Household adult/), ADULT_ID);
    expect(await screen.findByText('Sam Rivera')).toBeInTheDocument();
    expect(
      screen.getByText(/Everything in the basket is registered together\./),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start basket' }));
    expect(await screen.findByRole('list', { name: 'Basket lines' })).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.method === 'POST' && r.route === '/baskets');
    expect(post?.body).toEqual({
      ownerPersonId: ADULT_ID,
      fulfillmentMode: 'all_or_nothing',
      acceptPartialFulfillment: false,
    });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('shows each line with its own participant, eligibility, price and forms, and never signs for a guardian', async () => {
    const app = createTestApp({ routes: routes() });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const lines = await screen.findByRole('list', { name: 'Basket lines' });
    const line = within(lines).getAllByRole('listitem')[0]!;
    expect(await within(line).findByText('Alex Rivera')).toBeInTheDocument();
    expect(within(line).getByText(/price \$125\.00/)).toBeInTheDocument();
    expect(within(line).getByText('Eligible')).toBeInTheDocument();
    expect(
      within(line).getByText(/Staff never sign a guardian acknowledgment/),
    ).toBeInTheDocument();
    const facts = screen.getByLabelText('Basket');
    expect(await within(facts).findByText('Front desk 1')).toBeInTheDocument(); // Walkthrough issues 4 and 7 (adapted): words, no code, id or raw state.
    // Household adult and payer (the adult, as no other payer is named).
    expect(await within(facts).findAllByText('Sam Rivera')).toHaveLength(2);
  });

  describe('SPK-REG-009: a waiver the parent signs in the app while the desk has the basket open', () => {
    const waiting = {
      ...basket(),
      lines: basket().lines.map((line) => ({
        ...line,
        eligibility: {
          ...eligibility(false),
          reasons: [
            {
              code: 'waiver_missing',
              severity: 'blocking' as const,
              message: '"Liability waiver" has not been accepted for the participant.',
              source: { type: 'waiver' as const, id: null },
              requiredAction: 'accept_waiver',
            },
          ],
        },
      })),
    };
    /** The API evaluates an open basket when it is read: refused until the parent signs. */
    function deskWithParentSigning() {
      let signed = false;
      const app = createTestApp({
        routes: routes({
          'GET /baskets/{id}': () => fakeResponse(200, signed ? basket() : waiting),
        }),
      });
      return { app, sign: () => (signed = true) };
    }
    const MISSING = /has not been accepted for the participant/;

    it('shows it when the desk comes back to the page', async () => {
      const { app, sign } = deskWithParentSigning();
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      expect(await screen.findByText(MISSING)).toBeInTheDocument();
      sign();
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await waitFor(() => expect(screen.queryByText(MISSING)).toBeNull());
      expect(screen.getByText('Eligible')).toBeInTheDocument();
      focusManager.setFocused(undefined);
    });

    it('SPK-REG-011: a family without the app accepts the waiver at the desk: the page leads to the record where that is done', async () => {
      const { app } = deskWithParentSigning();
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      const hint = (
        await screen.findByText(/No app\? Let them accept the waiver on your screen/)
      ).closest('.caption') as HTMLElement;
      expect(within(hint).getByRole('link')).toHaveAttribute('href', `/people/${PERSON_ID}`);
    });

    it('shows it on "Check again", which is offered only while something is missing', async () => {
      const user = userEvent.setup();
      const { app, sign } = deskWithParentSigning();
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      const again = await screen.findByRole('button', { name: 'Check again' });
      await user.click(again);
      expect(await screen.findByText(MISSING)).toBeInTheDocument();
      sign();
      await user.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(screen.queryByText(MISSING)).toBeNull());
      expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    });

    it('SPK-REG-006: offers it while held places wait to be paid at the desk, too', async () => {
      const user = userEvent.setup();
      let signed = false;
      const app = createTestApp({
        routes: routes({
          'GET /baskets/{id}': () =>
            fakeResponse(200, signed ? HELD : { ...HELD, lines: waiting.lines }),
        }),
      });
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      expect(await screen.findByText(MISSING)).toBeInTheDocument();
      signed = true;
      await user.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(screen.queryByText(MISSING)).toBeNull());
      expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    });
  });

  it('adds a line through the same command customers use, then holds the places', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'POST /baskets/{id}/lines': ok(basket(), 201),
        'POST /baskets/{id}/hold': ok(HELD),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const form = await screen.findByRole('form', { name: 'Add a participant and offering' });
    const f = within(form);
    await user.type(f.getByLabelText(/^Participant/), PERSON_ID);
    await user.selectOptions(f.getByLabelText(/^Registration intent/), 'youth');
    await waitFor(() =>
      expect(f.getByRole('option', { name: 'Spring academy' })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: program'), PROGRAM_ID);
    await waitFor(() =>
      expect(f.getByRole('option', { name: /Spring academy U10/ })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: offering'), OFFERING_ID);
    await user.click(f.getByRole('button', { name: 'Add to basket' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/baskets/{id}/lines')?.body).toEqual({
        participantPersonId: PERSON_ID,
        offeringId: OFFERING_ID,
        intent: 'youth',
        quantity: 1,
        expectedRevision: 2,
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Hold the places' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/baskets/{id}/hold')).toBe(true),
    );
  });

  it('SPK-PAY-002: prices the held basket, records a terminal payment with its slip number and links the enrollment', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(HELD),
        'POST /registration-quotes': ok(quote(), 201),
        'POST /registration-checkouts': ok(checkout(), 201),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    expect(await screen.findByRole('list', { name: 'Capacity holds' })).toBeInTheDocument();
    expect(screen.getByText(/the places are released then/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Price the basket' }));
    const quoteGroup = await screen.findByRole('group', { name: 'Quote' });
    expect(within(quoteGroup).getByText(/Prices held until/)).toBeInTheDocument();
    const totals = within(quoteGroup).getByLabelText('Quote totals');
    const dueNow = within(totals).getByText('Due now').closest('div') as HTMLElement;
    expect(within(dueNow).getByText('$125.00')).toBeInTheDocument();
    expectNothingUndecided();
    expect(app.fake.requests.find((r) => r.route === '/registration-quotes')?.body).toEqual({
      basketId: BASKET_ID,
      discountCodes: [],
      creditIds: [],
      paymentPlan: { kind: 'full' },
    });

    const pay = screen.getByRole('form', { name: 'Take payment' });
    // The kind is never assumed, and a card through a payment provider is not offered.
    const method = within(pay).getByLabelText(/^Payment method/);
    expect(
      within(method)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose how it was paid', 'Cash', 'Check', 'Card on our own terminal']);
    await user.click(within(pay).getByRole('button', { name: 'Record payment and check out' }));
    expect(within(pay).getByText('Choose how the money was taken.')).toBeInTheDocument();
    await user.selectOptions(method, 'external_terminal');
    await chooseFacility(user, within(pay));
    // A terminal payment is found again by its slip number, so it is required.
    await user.click(within(pay).getByRole('button', { name: 'Record payment and check out' }));
    expect(within(pay).getByText('Enter the number on the terminal slip.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/registration-checkouts')).toBe(false);
    await user.type(within(pay).getByLabelText(/^Terminal slip number/), 'SLIP-0042');
    await user.click(within(pay).getByRole('button', { name: 'Record payment and check out' }));
    expect(await screen.findByRole('link', { name: 'Open the enrollment' })).toHaveAttribute(
      'href',
      `/registrations/enrollments/${ENROLLMENT_ID}`,
    );
    expect(app.fake.requests.find((r) => r.route === '/registration-checkouts')?.body).toEqual({
      quoteId: QUOTE_ID,
      authorizeFutureInstallments: false,
      payment: {
        method: 'cash',
        tenderKind: 'external_terminal',
        facilityId: FACILITY_A,
        evidence: { reference: 'SLIP-0042' },
      },
    });
  });

  it('SPK-PAY-002, SPK-UX-010: the quote says whose terms apply in words, never with the codes the record keeps', async () => {
    const user = userEvent.setup();
    const policies = {
      overpaymentPolicyVersionId: null,
      installmentPolicyVersionId: null as string | null,
      refundPolicyVersionId: null,
      defaults: [
        'installment: engineering default (POL-016, DEC-008)',
        'overpayment: hold as credit pending approval (POL-015, DEC-008)',
        'refund/compensation: refund (POL-009, DEC-009)',
      ],
    };
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(HELD),
        'POST /registration-quotes': () => fakeResponse(201, quote({ policies })),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Price the basket' }));
    const group = await screen.findByRole('group', { name: 'Quote' });
    expect(group).toHaveTextContent(
      'Refunds: standard terms. Overpayments: standard terms. Paying in parts: standard terms.',
    );
    expect(document.body).not.toHaveTextContent(/engineering|(?:POL|DEC)[- ]\d/u);
    // An approved version that leaves a term open says so.
    policies.installmentPolicyVersionId = BASKET_ID;
    policies.defaults = ['installment.noticeDaysBefore: engineering default 3 (POL-016, DEC-008)'];
    await user.click(screen.getByRole('button', { name: /price/i }));
    await waitFor(() =>
      expect(screen.getByRole('group', { name: 'Quote' })).toHaveTextContent(
        'Paying in parts: the approved terms, and standard terms for what they leave open.',
      ),
    );
    expect(document.body).not.toHaveTextContent(/engineering|(?:POL|DEC)[- ]\d/u);
  });

  it('SPK-PAY-013, SPK-PAY-015: the quote shows the per-class price, the count and the product, and which price applied and why', async () => {
    const user = userEvent.setup();
    const [base] = quote().lines;
    const line = base as NonNullable<typeof base>;
    const member = {
      priceMinor: 2000,
      entitlementDefinitionId: '0192f1a0-0000-7000-8000-000000002101',
      entitlementName: 'Annual membership',
      membershipEnrollmentId: null,
      checkedAt: '2026-11-02T15:00:00.000Z',
    };
    const sessionIds = Array.from(
      { length: 7 },
      (_, i) => `0192f1a0-0000-7000-8000-00000000300${i}`,
    );
    const priced = quote({
      lines: [
        {
          ...line,
          unitPriceMinor: 16800,
          baseAmountMinor: 16800,
          totalMinor: 16800,
          priceBasis: {
            pricingBasis: 'per_session',
            standardPriceMinor: 2400,
            appliedPrice: 'standard',
            appliedPriceMinor: 2400,
            member: { ...member, applied: false, reason: 'no_active_membership' },
            sessions: { count: 7, sessionIds, countedAt: '2026-11-02T15:00:00.000Z' },
            unitPriceMinor: 16800,
          },
        },
        {
          ...line,
          id: '0192f1a0-0000-7000-8000-000000000707',
          sequence: 2,
          unitPriceMinor: 25000,
          baseAmountMinor: 25000,
          totalMinor: 25000,
          priceBasis: {
            pricingBasis: 'term',
            standardPriceMinor: 30000,
            appliedPrice: 'member',
            appliedPriceMinor: 25000,
            member: {
              ...member,
              priceMinor: 25000,
              applied: true,
              reason: 'active_membership',
            },
            sessions: null,
            unitPriceMinor: 25000,
          },
        },
      ],
      subtotalMinor: 41800,
      totalMinor: 41800,
      dueNowMinor: 41800,
    });
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(HELD),
        'POST /registration-quotes': ok(priced, 201),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Price the basket' }));
    const lines = await screen.findByRole('table', { name: 'Quote lines' });
    const [, first, second] = within(lines).getAllByRole('row');
    expect(
      within(first as HTMLElement).getByText('$24.00 per class × 7 classes = $168.00'),
    ).toBeInTheDocument();
    expect(
      within(first as HTMLElement).getByText(
        'Standard price applied: Annual membership was not held when the quote was made.',
      ),
    ).toBeInTheDocument();
    expect(
      within(second as HTMLElement).getByText('Member price applied: Annual membership'),
    ).toBeInTheDocument();
    expect(within(second as HTMLElement).queryByText(/per class/)).not.toBeInTheDocument();
  });

  it('QUOTE_EXPIRED offers a new price; PAYMENT_OUTCOME_UNKNOWN says not to take payment again', async () => {
    const user = userEvent.setup();
    let checkouts = 0;
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(HELD),
        'POST /registration-quotes': ok(quote(), 201),
        'POST /registration-checkouts': () => {
          checkouts += 1;
          return checkouts === 1
            ? apiError(409, 'QUOTE_EXPIRED', {
                message: 'The quote has expired.',
                nextAction: 'request_new_quote',
              })()
            : apiError(409, 'PAYMENT_OUTCOME_UNKNOWN', {
                message: 'The payment outcome is not yet known.',
                nextAction: 'await_reconciliation',
                details: { paymentAttemptId: PAYMENT_ID, status: 'unknown' },
              })();
        },
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Price the basket' }));
    const pay = await screen.findByRole('form', { name: 'Take payment' });
    await user.selectOptions(within(pay).getByLabelText(/^Payment method/), 'cash');
    await chooseFacility(user, within(pay));
    await user.type(within(pay).getByLabelText(/^Receipt number/), 'SLIP-0042');
    await user.click(within(pay).getByRole('button', { name: 'Record payment and check out' }));
    expect(await screen.findByText('Quote expired')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Get a new price' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.route === '/registration-quotes')).toHaveLength(2),
    );
    const first = app.fake.requests.filter((r) => r.route === '/registration-quotes');
    expect(first[0]?.headers['idempotency-key']).not.toEqual(first[1]?.headers['idempotency-key']);

    const again = await screen.findByRole('form', { name: 'Take payment' });
    await user.click(within(again).getByRole('button', { name: 'Record payment and check out' }));
    expect(
      await screen.findByText('Recovery required: payment outcome unknown'),
    ).toBeInTheDocument();
    expect(screen.getByText(/Do not take payment again/)).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Open the payment attempt to reconcile it' }),
    ).toHaveAttribute('href', `/finance/payments/${PAYMENT_ID}`);
    // SPK-PAY-007: no second payment is invited until the attempt is reconciled.
    expect(screen.queryByRole('button', { name: 'Record payment and check out' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Price/ })).toBeNull();
  });

  it('SPK-PAY-009: uses the family’s registration credit when pricing, and offers no other credit', async () => {
    const user = userEvent.setup();
    const usable = credit({ status: 'active', remainingMinor: 4000 });
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(HELD),
        'GET /credits': ok({
          items: [
            usable,
            credit({
              id: '0192f1a0-0000-7000-8000-0000000007c1',
              status: 'active',
              remainingMinor: 9900,
              permittedUses: ['obligation'],
            }),
            credit({ id: '0192f1a0-0000-7000-8000-0000000007c2', status: 'pending_approval' }),
            credit({
              id: '0192f1a0-0000-7000-8000-0000000007c3',
              status: 'active',
              expiresAt: '2026-10-01T00:00:00.000Z',
            }),
          ],
          nextCursor: null,
        }),
        'POST /registration-quotes': (request) => {
          const used = (request.body as { creditIds: string[] }).creditIds.length > 0;
          return fakeResponse(
            201,
            used ? quote({ creditsAppliedMinor: 4000, dueNowMinor: 8500 }) : quote(),
          );
        },
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const box = await screen.findByRole('checkbox', {
      name: /Use the family's credit \(\$40\.00\)/,
    });
    expect(box).toBeChecked();
    expect(app.fake.requests.find((r) => r.route === '/credits')?.query).toMatchObject({
      ownerPersonId: ADULT_ID,
    });
    await user.click(screen.getByRole('button', { name: 'Price the basket' }));
    const totals = await screen.findByLabelText('Quote totals');
    expect(within(totals).getByText('$85.00')).toBeInTheDocument();
    const bodies = () =>
      app.fake.requests.filter((r) => r.route === '/registration-quotes').map((r) => r.body);
    expect(bodies()).toEqual([
      {
        basketId: BASKET_ID,
        discountCodes: [],
        creditIds: [usable.id],
        paymentPlan: { kind: 'full' },
      },
    ]);
    // Keeping the credit for later works the price out again without it.
    await user.click(box);
    await waitFor(() => expect(bodies()).toHaveLength(2));
    expect(bodies()[1]).toMatchObject({ creditIds: [] });
  });

  it('SPK-PAY-009: a credit that covers everything completes the registration without a payment', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(HELD),
        'GET /credits': ok({
          items: [credit({ status: 'active', remainingMinor: 20000 })],
          nextCursor: null,
        }),
        'POST /registration-quotes': ok(quote({ creditsAppliedMinor: 12500, dueNowMinor: 0 }), 201),
        'POST /registration-checkouts': ok(checkout({ paymentKind: 'none', receipt: null }), 201),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    await screen.findByRole('checkbox', { name: /Use the family's credit/ });
    await user.click(screen.getByRole('button', { name: 'Price the basket' }));
    const pay = await screen.findByRole('form', { name: 'Take payment' });
    expect(within(pay).getByText(/The credit covers it: nothing is left to pay/)).toBeVisible();
    expect(within(pay).queryByLabelText(/^Payment method/)).toBeNull();
    await user.click(within(pay).getByRole('button', { name: 'Complete registration' }));
    expect(await screen.findByRole('link', { name: 'Open the enrollment' })).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/registration-checkouts')?.body).toEqual({
      quoteId: QUOTE_ID,
      authorizeFutureInstallments: false,
    });
  });

  describe('SPK-PAY-012: a card payment that failed is finished at the desk', () => {
    const waiting = checkout({
      status: 'awaiting_payment',
      paymentKind: 'provider',
      payment: paymentAttempt({ status: 'failed' }),
      receipt: null,
      enrollmentIds: [],
      completedAt: null,
      nextAction: 'retry_payment',
    });
    const desk = () => mePermissions({ actions: ['finance.record_tender'] });

    it('says that cash for a checkout started by card was not recorded, and takes it on that checkout', async () => {
      const user = userEvent.setup();
      let paid = false;
      const app = createTestApp({
        routes: routes({
          'GET /me/permissions': desk(),
          'GET /baskets/{id}': ok(HELD),
          'POST /registration-quotes': ok(quote(), 201),
          'POST /registration-checkouts': apiError(409, 'RESOURCE_CONFLICT', {
            message: 'This registration was already started with another way of paying.',
            details: {
              code: 'CHECKOUT_EXISTS',
              checkoutId: waiting.id,
              status: 'awaiting_payment',
              paymentKind: 'provider',
            },
          }),
          'GET /registration-checkouts/{id}': () =>
            fakeResponse(200, paid ? checkout({ paymentKind: 'cash' }) : waiting),
          'GET /orders/{id}': ok(order()),
          'POST /registration-checkouts/{id}/payments': () => {
            paid = true;
            return fakeResponse(200, checkout({ paymentKind: 'cash' }));
          },
        }),
      });
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      await user.click(await screen.findByRole('button', { name: 'Price the basket' }));
      const first = await screen.findByRole('form', { name: 'Take payment' });
      await user.selectOptions(within(first).getByLabelText(/^Payment method/), 'cash');
      await chooseFacility(user, within(first));
      await user.click(within(first).getByRole('button', { name: 'Record payment and check out' }));

      expect(await screen.findByText(/This payment was not recorded/)).toBeInTheDocument();
      const finish = await screen.findByRole('form', { name: 'Take payment at the desk' });
      expect(screen.queryByRole('form', { name: 'Take payment' })).toBeNull();
      await user.selectOptions(within(finish).getByLabelText(/^Payment method/), 'check');
      await chooseFacility(user, within(finish));
      await user.type(within(finish).getByLabelText(/^Check number/), '1042');
      await user.click(within(finish).getByRole('button', { name: 'Take payment at the desk' }));
      expect(await screen.findByRole('link', { name: 'Open the enrollment' })).toBeInTheDocument();
      const sent = app.fake.requests.find(
        (r) => r.route === '/registration-checkouts/{id}/payments' && r.method === 'POST',
      );
      expect(sent?.params).toEqual({ id: waiting.id });
      expect(sent?.body).toEqual({
        tender: {
          tenderKind: 'check',
          facilityId: FACILITY_A,
          evidence: { reference: '1042' },
        },
      });
      expect(app.fake.requests.filter((r) => r.route === '/registration-checkouts')).toHaveLength(
        1,
      );
    });

    it('offers the desk payment for a basket whose card was declined, found through its order', async () => {
      const app = createTestApp({
        routes: routes({
          'GET /me/permissions': desk(),
          'GET /baskets/{id}': ok({
            ...HELD,
            status: 'checking_out',
            orderRef: ORDER_ID,
            lastOperationId: OPERATION_ID,
          }),
          'GET /operations/{id}': ok(operation({ status: 'running' })),
          'GET /payments': ok({ items: [paymentAttempt({ status: 'failed' })], nextCursor: null }),
          'GET /registration-checkouts/{id}': ok(waiting),
          'GET /orders/{id}': ok(order()),
        }),
      });
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      expect(
        await screen.findByRole('form', { name: 'Take payment at the desk' }),
      ).toBeInTheDocument();
      expect(screen.getByText('The card payment did not go through')).toBeInTheDocument();
      expect(screen.queryByTestId('checkout-in-progress')).toBeNull();
      // The operation runs while the checkout waits for money: nothing warns against taking it.
      await waitFor(() =>
        expect(app.fake.requests.some((r) => r.route === '/operations/{id}')).toBe(true),
      );
      expect(await screen.findByText('Operation running')).toBeInTheDocument();
      expect(screen.queryByText(/do not take payment again/i)).toBeNull();
    });

    it('SPK-AT-006: takes no money once the held place ran out, and says what to do instead', async () => {
      const app = createTestApp({
        routes: routes({
          'GET /me/permissions': desk(),
          'GET /baskets/{id}': ok({
            ...HELD,
            status: 'checking_out',
            holdExpiresAt: '2026-10-24T11:59:00.000Z',
            orderRef: ORDER_ID,
            lastOperationId: OPERATION_ID,
          }),
          'GET /operations/{id}': ok(operation({ status: 'running' })),
          'GET /payments': ok({ items: [paymentAttempt({ status: 'failed' })], nextCursor: null }),
          'GET /registration-checkouts/{id}': ok(waiting),
          'GET /orders/{id}': ok(order()),
        }),
      });
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      const state = await screen.findByRole('region', {
        name: 'Card payment that did not go through',
      });
      expect(state).toHaveTextContent(/Do not take money for it here/);
      expect(within(state).getByRole('link', { name: 'close it now' })).toHaveAttribute(
        'href',
        `/finance/checkouts/${waiting.id}`,
      );
      expect(screen.queryByRole('form', { name: 'Take payment at the desk' })).toBeNull();
    });

    it('offers no payment while the card payment can still go through', async () => {
      const app = createTestApp({
        routes: routes({
          'GET /me/permissions': desk(),
          'GET /baskets/{id}': ok({
            ...HELD,
            status: 'checking_out',
            orderRef: ORDER_ID,
            lastOperationId: OPERATION_ID,
          }),
          'GET /operations/{id}': ok(operation({ status: 'running' })),
          'GET /payments': ok({
            items: [paymentAttempt({ status: 'processing' })],
            nextCursor: null,
          }),
          'GET /registration-checkouts/{id}': ok(
            checkout({ ...waiting, payment: paymentAttempt({ status: 'processing' }) }),
          ),
        }),
      });
      render(app.at(`/registrations/assisted/${BASKET_ID}`));
      expect(await screen.findByTestId('checkout-in-progress')).toBeInTheDocument();
      await waitFor(() =>
        expect(app.fake.requests.some((r) => r.route === '/registration-checkouts/{id}')).toBe(
          true,
        ),
      );
      expect(screen.queryByRole('form', { name: 'Take payment at the desk' })).toBeNull();
    });
  });

  it('SPK-REG-007: explains that held places run out before an approval, and still lets staff hold them', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok(basket({ approvalPending: true })),
        'POST /baskets/{id}/hold': ok({ ...HELD, approvalPending: true }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    expect(
      await screen.findByText(/Held places are released after a few minutes/),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'approval' })).toHaveAttribute(
      'href',
      '/registrations/queue',
    );
    await user.click(screen.getByRole('button', { name: 'Hold the places' }));
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/baskets/{id}/hold')).toBe(true),
    );
  });

  it('SPK-PAY-007: a basket already checking out (after a reload) follows its checkout and never invites a second payment', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok({
          ...HELD,
          status: 'checking_out',
          orderRef: ORDER_ID,
          lastOperationId: OPERATION_ID,
        }),
        'GET /operations/{id}': ok(
          operation({
            status: 'recovery_required',
            error: { code: 'FULFILLMENT_INCOMPLETE', message: 'A line could not be confirmed.' },
          }),
        ),
        'GET /payments': ok({
          items: [paymentAttempt({ status: 'unknown', unknownSince: '2026-10-24T11:00:00.000Z' })],
          nextCursor: null,
        }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const state = await screen.findByTestId('checkout-in-progress');
    expect(state).toHaveTextContent('Checkout in progress: do not take payment again');
    const refs = await screen.findByLabelText('Checkout references');
    expect(within(refs).getByRole('link', { name: 'Open the order' })).toHaveAttribute(
      'href',
      `/finance/orders/${ORDER_ID}`,
    );
    expect(await within(refs).findByText('Operation recovery required')).toBeInTheDocument();
    expect(screen.getByText(/FULFILLMENT_INCOMPLETE: A line could not be confirmed/)).toBeVisible();
    const attempts = await screen.findByRole('list', { name: 'Payment attempts of the order' });
    expect(
      within(attempts).getByText('Attempt unknown: reconcile before any retry'),
    ).toBeInTheDocument();
    expect(within(attempts).getByRole('link', { name: 'Open the checkout' })).toHaveAttribute(
      'href',
      `/finance/checkouts/0192f1a0-0000-7000-8000-000000000704`,
    );
    expect(app.fake.requests.find((r) => r.route === '/payments')?.query).toMatchObject({
      orderId: ORDER_ID,
    });
    expect(app.fake.requests.find((r) => r.route === '/operations/{id}')?.params).toEqual({
      id: OPERATION_ID,
    });
    expect(screen.queryByRole('form', { name: 'Take payment' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Price/ })).toBeNull();
  });

  it('FIN-04: a fulfilled basket opens the checkout its operation names; payment attempts not readable are not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': ok({
          ...HELD,
          status: 'fulfilled',
          orderRef: ORDER_ID,
          lastOperationId: OPERATION_ID,
        }),
        'GET /operations/{id}': ok(
          operation({
            status: 'succeeded',
            result: { checkoutId: '0192f1a0-0000-7000-8000-000000000704', orderId: ORDER_ID },
            completedAt: '2026-10-24T11:59:00.000Z',
          }),
        ),
        'GET /registration-checkouts/{id}': ok(checkout()),
        'GET /payments': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
        }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    expect(await screen.findByText('Operation succeeded')).toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Open the enrollment' })).toHaveAttribute(
      'href',
      `/registrations/enrollments/${ENROLLMENT_ID}`,
    );
    expect(await screen.findByText('Not available')).toBeInTheDocument();
  });

  it('ENR-05: offers only the intents the offering accepts, with the participant’s read-only eligibility', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/registration-options': ok({
          offeringId: OFFERING_ID,
          availableIntents: ['youth', 'trial'],
          unavailableIntents: [],
          seasonId: null,
          participants: [
            {
              personId: PERSON_ID,
              intents: [
                { intent: 'youth', eligibility: eligibility(false) },
                { intent: 'trial', eligibility: eligibility(true) },
              ],
            },
          ],
        }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const form = await screen.findByRole('form', { name: 'Add a participant and offering' });
    const f = within(form);
    await user.type(f.getByLabelText(/^Participant/), PERSON_ID);
    await waitFor(() =>
      expect(f.getByRole('option', { name: 'Spring academy' })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: program'), PROGRAM_ID);
    await waitFor(() =>
      expect(f.getByRole('option', { name: /Spring academy U10/ })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: offering'), OFFERING_ID);
    expect(
      await f.findByText(/This offering accepts: Youth enrollment, Trial/),
    ).toBeInTheDocument();
    const intents = within(f.getByLabelText(/^Registration intent/))
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(intents).toEqual(['Choose an intent', 'Youth enrollment', 'Trial']);
    await user.selectOptions(f.getByLabelText(/^Registration intent/), 'youth');
    const preview = f.getByRole('group', { name: 'Eligibility before adding (read only)' });
    expect(within(preview).getByText('Not eligible')).toBeInTheDocument();
    expect(
      app.fake.requests.find((r) => r.route === '/offerings/{id}/registration-options')?.query,
    ).toEqual({ participantPersonIds: PERSON_ID });
  });

  it('SPK-COMP-001: a new team is never a line here; the screen says where a team is entered', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/registration-options': ok({
          offeringId: OFFERING_ID,
          availableIntents: ['join_team', 'create_team_entry'],
          unavailableIntents: [],
          seasonId: null,
          participants: [],
        }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const f = within(await screen.findByRole('form', { name: 'Add a participant and offering' }));
    await waitFor(() =>
      expect(f.getByRole('option', { name: 'Spring academy' })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: program'), PROGRAM_ID);
    await waitFor(() =>
      expect(f.getByRole('option', { name: /Spring academy U10/ })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: offering'), OFFERING_ID);
    expect(await f.findByText(/A new team is not added here/)).toBeInTheDocument();
    expect(f.queryByRole('option', { name: 'Create a team entry' })).not.toBeInTheDocument();
  });

  it('CAPABILITIES-07 / DEC-016: an intent whose switch is off is not offered; the turned-off reason is shown and a stale choice is refused before sending', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /offerings/{id}/registration-options': ok({
          offeringId: OFFERING_ID,
          availableIntents: [],
          unavailableIntents: [
            {
              intent: 'membership',
              code: 'CAPABILITY_DISABLED',
              capability: 'memberships',
              applicabilityReferences: ['DEC-016', 'DEC-072'],
            },
          ],
          seasonId: null,
          participants: [{ personId: PERSON_ID, intents: [] }],
        }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    const form = await screen.findByRole('form', { name: 'Add a participant and offering' });
    const f = within(form);
    // Before an offering is chosen the choices come from the permission view: every switch is off
    // by default, so no Package G intent is offered.
    const before = within(f.getByLabelText(/^Registration intent/))
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(before).not.toContain('Membership (when applicable)');
    expect(before).not.toContain('Pickup');
    expect(before).toContain('Youth enrollment');
    await user.type(f.getByLabelText(/^Participant/), PERSON_ID);
    await waitFor(() =>
      expect(f.getByRole('option', { name: 'Spring academy' })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: program'), PROGRAM_ID);
    await waitFor(() =>
      expect(f.getByRole('option', { name: /Spring academy U10/ })).toBeInTheDocument(),
    );
    await user.selectOptions(f.getByLabelText('Offering: offering'), OFFERING_ID);
    expect(
      await f.findByText(/This offering takes no intent that can be added now/),
    ).toBeInTheDocument();
    expect(f.getByTestId('intents-turned-off')).toHaveTextContent(
      'Turned off, not offered: Membership (when applicable): Memberships turned off.',
    );
    // The decisions behind the switch stay on the element for support, never in the words.
    expectDecisions(f.getByTestId('intents-turned-off'), 'DEC-016', 'DEC-072');
    const intents = within(f.getByLabelText(/^Registration intent/))
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(intents).toEqual(['Choose an intent']);
    expect(f.queryByRole('group', { name: 'Eligibility before adding (read only)' })).toBeNull();
    await user.click(f.getByRole('button', { name: 'Add to basket' }));
    expect(
      app.fake.requests.filter((r) => r.method === 'POST' && r.route === '/baskets/{id}/lines'),
    ).toEqual([]);
  });

  it('ID-03: finds the household adult by name (names only) and fills the reference', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': ok({
          items: [
            {
              id: ADULT_ID,
              givenName: 'Sam',
              familyName: 'Rivera',
              kind: 'adult',
              status: 'active',
              matchedOn: 'name',
            },
          ],
          nextCursor: null,
        }),
      }),
    });
    render(app.at('/registrations/assisted'));
    const finder = await screen.findByRole('group', { name: 'Find the household adult' });
    await user.type(within(finder).getByLabelText(/^Find the household adult/), 'R');
    await user.click(
      within(finder).getByRole('button', { name: 'Search for the household adult' }),
    );
    expect(within(finder).getByText('Enter at least two characters.')).toBeInTheDocument();
    expect(app.fake.requests.some((r) => r.route === '/people')).toBe(false);
    await user.type(within(finder).getByLabelText(/^Find the household adult/), 'iv');
    await user.click(
      within(finder).getByRole('button', { name: 'Search for the household adult' }),
    );
    await user.click(
      await within(finder).findByRole('button', { name: 'Use Sam Rivera as the household adult' }),
    );
    expect(screen.getByLabelText(/^Household adult/)).toHaveAttribute('data-person-id', ADULT_ID);
    expect(app.fake.requests.find((r) => r.route === '/people')?.query).toEqual({
      query: 'Riv',
      limit: '10',
    });
  });

  it('ID-03: Enter in the payer search searches and never starts the basket without the payer', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': ok({
          items: [
            {
              id: ADULT_ID,
              givenName: 'Sam',
              familyName: 'Rivera',
              kind: 'adult',
              status: 'active',
              matchedOn: 'name',
            },
          ],
          nextCursor: null,
        }),
      }),
    });
    render(app.at('/registrations/assisted'));
    await user.type(await screen.findByLabelText(/^Household adult/), PERSON_ID);
    const finder = screen.getByRole('group', { name: 'Find the payer' });
    await user.type(within(finder).getByLabelText(/^Find the payer/), 'Rivera{Enter}');
    expect(
      await within(finder).findByRole('button', { name: 'Use Sam Rivera as the payer' }),
    ).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/people')?.query).toMatchObject({
      query: 'Rivera',
    });
    // The basket form was not submitted: no basket with the household adult as payer.
    expect(app.fake.requests.some((r) => r.method === 'POST' && r.route === '/baskets')).toBe(
      false,
    );
  });

  it('a person search the viewer may not use is not available, and the reference stays', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /people': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
        }),
      }),
    });
    render(app.at('/registrations/assisted'));
    const finder = await screen.findByRole('group', { name: 'Find the payer' });
    await user.type(within(finder).getByLabelText(/^Find the payer/), 'Rivera');
    await user.click(within(finder).getByRole('button', { name: 'Search for the payer' }));
    expect(
      await within(finder).findByText(/Person search is not available to you/),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^Payer/)).toHaveValue('');
  });

  it('shows a basket the viewer may not see as not available', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /baskets/{id}': () =>
          fakeResponse(404, {
            code: 'NOT_FOUND',
            message: 'The requested basket was not found.',
            correlationId: 'c',
            nextAction: 'verify_reference',
          }),
      }),
    });
    render(app.at(`/registrations/assisted/${BASKET_ID}`));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Hold the places' })).toBeNull();
  });
});
