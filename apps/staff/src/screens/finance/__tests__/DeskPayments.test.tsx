/**
 * Money taken at the desk on a balance (SPK-PAY-012, SPK-PAY-004, SPK-PAY-005, SPK-PAY-008,
 * SPK-PAY-010): taking a payment with its slip or check number, picking a player's share, asking
 * before more than is owed is recorded, the receipt, and putting a payment right or handing it
 * back with a reason, offered only to the roles that may.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { chooseFacility } from '../../../features/registration-finance/__tests__/choose-facility';
import { FACILITY_A, createTestApp, mePermissions } from '../../../testing/test-app';
import {
  ADULT_ID,
  CASH_TENDER_ID,
  OBLIGATION_ID,
  ORDER_ID,
  PERSON_ID,
  cashTender,
  nameRoutes,
  obligation,
  ok,
  order,
  paymentAttempt,
} from '../../../features/registration-finance/__tests__/fixtures';

const FINANCE = ['finance.record_tender', 'finance.read_tenders', 'finance.refund'];
const ALL = [...FINANCE, 'finance.void_tender'];
const SHARE_ID = '0192f1a0-0000-7000-8000-000000001012';

function routes(
  actions: string[],
  extra: Record<string, FakeHandler> = {},
): Record<string, FakeHandler> {
  return {
    ...nameRoutes(),
    'GET /me/permissions': mePermissions({ actions }),
    'GET /obligations/{id}': ok(obligation({ orderId: null })),
    'GET /cash-tenders': ok({ items: [], nextCursor: null }),
    ...extra,
  };
}

const sent = (app: ReturnType<typeof createTestApp>, route: string) =>
  app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

async function paymentForm() {
  return within(await screen.findByRole('form', { name: 'Take a payment' }));
}

describe('taking a payment on a balance (SCR-S-35)', () => {
  it('SPK-PAY-012: records a check with its number for what is still owed, then shows the receipt', async () => {
    const user = userEvent.setup();
    const print = vi.fn();
    vi.stubGlobal('print', print);
    let paid = false;
    const app = createTestApp({
      routes: routes(FINANCE, {
        'GET /obligations/{id}': () =>
          fakeResponse(
            200,
            obligation({
              orderId: null,
              ...(paid
                ? {
                    status: 'settled',
                    totals: {
                      amountMinor: 12500,
                      receivedMinor: 12500,
                      allocatedMinor: 12500,
                      remainingMinor: 0,
                      excessMinor: 0,
                      currency: 'USD',
                    },
                  }
                : {}),
            }),
          ),
        'POST /cash-tenders': () => {
          paid = true;
          return fakeResponse(
            201,
            cashTender({ tenderKind: 'check', evidence: { reference: '1043' } }),
          );
        },
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const f = await paymentForm();
    expect(f.getByLabelText(/^Amount taken/)).toHaveValue('75.00');
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    expect(f.getByText('Choose how the money was taken.')).toBeInTheDocument();
    await user.selectOptions(f.getByLabelText(/^Payment method/), 'check');
    await chooseFacility(user, f);
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    expect(f.getByText('Enter the check number.')).toBeInTheDocument();
    expect(sent(app, '/cash-tenders')).toHaveLength(0);
    await user.type(f.getByLabelText(/^Check number/), '1043');
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    const receipt = await screen.findByRole('region', { name: 'Receipt' });
    expect(receipt).toHaveTextContent('Spring academy U10 installments');
    expect(receipt).toHaveTextContent('Paid $75.00 · Check, number 1043');
    expect(await within(receipt).findByText('Sam Rivera')).toBeInTheDocument();
    expect(await screen.findByText(/Nothing is owed any more/)).toBeInTheDocument();
    expect(sent(app, '/cash-tenders')[0]?.body).toEqual({
      obligationId: OBLIGATION_ID,
      facilityId: FACILITY_A,
      tenderKind: 'check',
      amountMinor: 7500,
      currency: 'USD',
      evidence: { reference: '1043' },
    });
    await user.click(screen.getByRole('button', { name: 'Print receipt' }));
    expect(print).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });

  it('SPK-PAY-012: money taken here stops an open card page, so the attempts are read again', async () => {
    const user = userEvent.setup();
    let taken = false;
    const app = createTestApp({
      routes: routes(FINANCE, {
        'GET /payments': () =>
          fakeResponse(200, {
            items: [
              paymentAttempt({
                status: taken ? 'canceled' : 'action_required',
                waitingFor: taken ? null : 'card_page',
              }),
            ],
            nextCursor: null,
          }),
        'POST /cash-tenders': () => {
          taken = true;
          return fakeResponse(201, cashTender({ amountMinor: 7500 }));
        },
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const f = await paymentForm();
    expect(await screen.findByText('Attempt waiting for the payer')).toBeInTheDocument();
    await user.selectOptions(f.getByLabelText(/^Payment method/), 'cash');
    await chooseFacility(user, f);
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    expect(await screen.findByText('Attempt canceled')).toBeInTheDocument();
    expect(screen.queryByText('Attempt waiting for the payer')).toBeNull();
  });

  it('SPK-PAY-005: more than is owed is asked about before it is sent', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes(FINANCE, { 'POST /cash-tenders': ok(cashTender({ amountMinor: 8000 }), 201) }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const f = await paymentForm();
    await user.selectOptions(f.getByLabelText(/^Payment method/), 'cash');
    await chooseFacility(user, f);
    await user.clear(f.getByLabelText(/^Amount taken/));
    await user.type(f.getByLabelText(/^Amount taken/), '80');
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    expect(f.getByText(/Only \$75\.00 is still owed/)).toBeInTheDocument();
    expect(sent(app, '/cash-tenders')).toHaveLength(0);
    await user.click(f.getByLabelText('We really took $5.00 more than is owed'));
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    await waitFor(() =>
      expect(sent(app, '/cash-tenders')[0]?.body).toMatchObject({
        amountMinor: 8000,
        acceptExcess: true,
        evidence: { reference: 'Cash at the front desk' },
      }),
    );
  });

  it("SPK-PAY-004: a team fee the players share is paid by picking the player's share", async () => {
    const user = userEvent.setup();
    const team = obligation({
      orderId: null,
      debtor: {
        kind: 'team_entry',
        personId: null,
        teamEntryId: '0192f1a0-0000-7000-8000-000000001010',
      },
      mode: 'team_with_contributions',
      responsiblePayerPersonId: null,
      contributions: [
        {
          id: SHARE_ID,
          requestedPersonId: PERSON_ID,
          amountMinor: 5000,
          currency: 'USD',
          status: 'requested',
          paidAt: null,
        },
        {
          id: `${SHARE_ID.slice(0, -1)}3`,
          requestedPersonId: ADULT_ID,
          amountMinor: 5000,
          currency: 'USD',
          status: 'paid',
          paidAt: null,
        },
      ],
    });
    const app = createTestApp({
      routes: routes(FINANCE, {
        'GET /obligations/{id}': ok(team),
        'GET /team-entries/{id}': ok({ entry: {}, team: { name: 'Riverside Rovers' } }),
        'GET /person-names': ok({
          items: [
            {
              personId: PERSON_ID,
              kind: 'child',
              givenName: 'Alex',
              familyName: 'Rivera',
              displayName: 'Alex Rivera',
            },
          ],
        }),
        'POST /cash-tenders': ok(cashTender({ amountMinor: 5000 }), 201),
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const f = await paymentForm();
    // Without a share, a team fee needs to know who paid.
    await user.selectOptions(f.getByLabelText(/^Payment method/), 'external_terminal');
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    expect(f.getByText('Choose who paid.')).toBeInTheDocument();
    const share = f.getByLabelText(/^Whose share/);
    // Only the share still asked for is offered, by name.
    expect(await within(share).findByRole('option', { name: 'Alex Rivera: $50.00' })).toBeVisible();
    expect(within(share).getAllByRole('option')).toHaveLength(2);
    await user.selectOptions(share, SHARE_ID);
    expect(f.getByLabelText(/^Amount taken/)).toHaveValue('50.00');
    await chooseFacility(user, f);
    await user.type(f.getByLabelText(/^Terminal slip number/), 'A-778');
    await user.click(f.getByRole('button', { name: 'Record the payment' }));
    await waitFor(() =>
      expect(sent(app, '/cash-tenders')[0]?.body).toEqual({
        obligationId: OBLIGATION_ID,
        facilityId: FACILITY_A,
        tenderKind: 'external_terminal',
        amountMinor: 5000,
        currency: 'USD',
        contributionRequestId: SHARE_ID,
        evidence: { reference: 'A-778' },
      }),
    );
  });

  it('SPK-PAY-007: no payment is offered while a card payment is on its way, or when nothing is owed', async () => {
    const settled = obligation({ orderId: null, status: 'settled' });
    const app = createTestApp({ routes: routes(ALL, { 'GET /obligations/{id}': ok(settled) }) });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    await screen.findByRole('heading', { name: 'Spring academy U10 installments' });
    expect(screen.queryByRole('form', { name: 'Take a payment' })).toBeNull();
  });
});

describe('putting a desk payment right (SPK-PAY-008, SPK-PAY-010)', () => {
  it('hands cash back with a reason, never more than is left of the payment', async () => {
    const user = userEvent.setup();
    let returned = false;
    const app = createTestApp({
      routes: routes(ALL, {
        'GET /cash-tenders': () =>
          fakeResponse(200, {
            items: [
              cashTender(
                returned
                  ? {
                      refundableMinor: 5000,
                      canVoid: false,
                      reversals: [
                        {
                          id: '0192f1a0-0000-7000-8000-000000001406',
                          kind: 'refund',
                          amountMinor: 2500,
                          reopenedMinor: 0,
                          creditMinor: 0,
                          currency: 'USD',
                          facilityId: FACILITY_A,
                          reference: 'Cash handed back at the front desk',
                          reason: 'One class canceled',
                          reversedByPersonId: ADULT_ID,
                          reversedAt: '2026-10-24T19:00:00.000Z',
                        },
                      ],
                    }
                  : {},
              ),
            ],
            nextCursor: null,
          }),
        'POST /cash-tenders/{id}/refunds': () => {
          returned = true;
          return fakeResponse(201, cashTender());
        },
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const list = await screen.findByRole('list', { name: 'Payments taken at the desk' });
    expect(list).toHaveTextContent('$75.00 · Cash');
    await user.click(within(list).getByRole('button', { name: 'Return money' }));
    const f = within(screen.getByRole('form', { name: 'Return money' }));
    await user.clear(f.getByLabelText(/^Amount to return/));
    await user.type(f.getByLabelText(/^Amount to return/), '90');
    await user.click(f.getByRole('button', { name: 'Record the money returned' }));
    expect(f.getByText(/At most \$75\.00 of this payment is left/)).toBeInTheDocument();
    expect(f.getByText('Say why the money goes back.')).toBeInTheDocument();
    await user.clear(f.getByLabelText(/^Amount to return/));
    await user.type(f.getByLabelText(/^Amount to return/), '25');
    await user.type(f.getByLabelText(/^Reason/), 'One class canceled');
    await user.click(f.getByRole('button', { name: 'Record the money returned' }));
    expect(await screen.findByText('$25.00 recorded as handed back.')).toBeInTheDocument();
    expect(await screen.findByText('$25.00 handed back')).toBeInTheDocument();
    const request = sent(app, '/cash-tenders/{id}/refunds')[0];
    expect(request?.path).toContain(CASH_TENDER_ID);
    expect(request?.body).toEqual({
      amountMinor: 2500,
      from: 'payment',
      facilityId: FACILITY_A,
      evidence: { reference: 'Cash handed back at the front desk' },
      reason: 'One class canceled',
    });
    // Part of it went back, so it can no longer be called a mistake.
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Entered by mistake' })).toBeNull(),
    );
  });

  it('takes off a payment entered by mistake, and records a check the bank returned', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes(ALL, {
        'GET /cash-tenders': ok({
          items: [cashTender({ tenderKind: 'check', evidence: { reference: '1043' } })],
          nextCursor: null,
        }),
        'POST /cash-tenders/{id}/void': ok(cashTender(), 201),
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const list = await screen.findByRole('list', { name: 'Payments taken at the desk' });
    await user.click(within(list).getByRole('button', { name: 'Entered by mistake' }));
    let f = within(screen.getByRole('form', { name: 'Entered by mistake' }));
    await user.click(f.getByRole('button', { name: 'Take the payment off' }));
    expect(f.getByText('Say what happened.')).toBeInTheDocument();
    await user.type(f.getByLabelText(/^Reason/), 'Wrong family');
    await user.click(f.getByRole('button', { name: 'Take the payment off' }));
    expect(await screen.findByText(/what it paid is owed again\.$/)).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: 'Check returned by the bank' }));
    f = within(screen.getByRole('form', { name: 'Check returned by the bank' }));
    await user.type(f.getByLabelText(/^Reason/), 'No funds');
    await user.click(f.getByRole('button', { name: 'Record the returned check' }));
    await waitFor(() => expect(sent(app, '/cash-tenders/{id}/void')).toHaveLength(2));
    expect(sent(app, '/cash-tenders/{id}/void').map((r) => r.body)).toEqual([
      { kind: 'void', reason: 'Wrong family' },
      { kind: 'returned_check', reason: 'No funds' },
    ]);
  });

  it('SPK-PAY-009: the extra of an overpayment is handed back whole, and a card needs its refund slip', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes(ALL, {
        'GET /cash-tenders': ok({
          items: [
            cashTender({
              tenderKind: 'external_terminal',
              amountMinor: 8000,
              refundableMinor: 7500,
              heldCreditMinor: 500,
              evidence: { reference: 'A-778' },
            }),
          ],
          nextCursor: null,
        }),
        'POST /cash-tenders/{id}/refunds': ok(cashTender(), 201),
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Hand back the extra' }));
    const f = within(screen.getByRole('form', { name: 'Hand back the extra' }));
    expect(f.queryByLabelText(/^Amount to return/)).toBeNull();
    await user.type(f.getByLabelText(/^Reason/), 'Charged twice');
    await user.click(f.getByRole('button', { name: 'Record the money returned' }));
    expect(f.getByText('Enter the number on the refund slip.')).toBeInTheDocument();
    await user.type(f.getByLabelText(/^Refund slip number/), 'R-12');
    await user.click(f.getByRole('button', { name: 'Record the money returned' }));
    await waitFor(() =>
      expect(sent(app, '/cash-tenders/{id}/refunds')[0]?.body).toMatchObject({
        amountMinor: 500,
        from: 'held_credit',
        evidence: { reference: 'R-12' },
      }),
    );
  });

  it('the front desk sees the payments and prints a receipt again, but cannot take one back', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes(['finance.record_tender', 'finance.read_tenders'], {
        'GET /cash-tenders': ok({ items: [cashTender()], nextCursor: null }),
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    const list = await screen.findByRole('list', { name: 'Payments taken at the desk' });
    for (const name of ['Return money', 'Entered by mistake'])
      expect(within(list).queryByRole('button', { name })).toBeNull();
    await user.click(within(list).getByRole('button', { name: 'Receipt' }));
    expect(screen.getByRole('region', { name: 'Receipt' })).toHaveTextContent('Paid $75.00 · Cash');
  });

  it('an order lists the desk payments that paid it; without the read nothing is asked', async () => {
    const orderRoutes = { 'GET /orders/{id}': ok(order({ installmentPlanId: null })) };
    const app = createTestApp({
      routes: routes(ALL, {
        ...orderRoutes,
        'GET /cash-tenders': ok({
          items: [cashTender({ obligationId: null })],
          nextCursor: null,
        }),
      }),
    });
    const { unmount } = render(app.at(`/finance/orders/${ORDER_ID}`));
    const list = await screen.findByRole('list', { name: 'Payments taken at the desk' });
    expect(within(list).getByRole('button', { name: 'Return money' })).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/cash-tenders')?.query).toMatchObject({
      orderId: ORDER_ID,
    });
    unmount();
    const other = createTestApp({ routes: routes([], orderRoutes) });
    render(other.at(`/finance/orders/${ORDER_ID}`));
    await screen.findByRole('list', { name: 'Obligations of the order' });
    expect(other.fake.requests.some((r) => r.route === '/cash-tenders')).toBe(false);
  });
});

describe('canceling a fee that staff recorded (SCR-S-35)', () => {
  const team = (over: Record<string, unknown> = {}) =>
    obligation({ orderId: null, source: { kind: 'team_fee', id: null }, revision: 3, ...over });

  it('SPK-PAY-010: a fee entered wrong is canceled with a reason, and the screen says what is not asked for any more', async () => {
    const user = userEvent.setup();
    let canceled = false;
    const app = createTestApp({
      routes: routes(['finance.manage_obligations'], {
        'GET /obligations/{id}': () =>
          fakeResponse(200, team(canceled ? { status: 'canceled' } : {})),
        'POST /obligations/{id}/cancel': () => {
          canceled = true;
          return fakeResponse(201, team({ status: 'canceled' }));
        },
      }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Cancel the fee' }));
    const form = within(screen.getByRole('form', { name: 'Cancel the fee' }));
    await user.click(form.getByRole('button', { name: 'Cancel this fee' }));
    expect(form.getByText('Say why the fee is canceled.')).toBeInTheDocument();
    expect(sent(app, '/obligations/{id}/cancel')).toHaveLength(0);
    await user.type(form.getByLabelText(/^Reason/), 'Entered with the wrong amount');
    await user.click(form.getByRole('button', { name: 'Cancel this fee' }));
    expect(
      await screen.findByText('The fee is canceled: $75.00 is not asked for any more.'),
    ).toBeInTheDocument();
    expect(sent(app, '/obligations/{id}/cancel')[0]?.body).toEqual({
      reason: 'Entered with the wrong amount',
      expectedRevision: 3,
    });
  });

  it.each([
    ['a registration still owes it', ['finance.manage_obligations'], { source: { kind: 'order' } }],
    ['nothing of it is open', ['finance.manage_obligations'], { status: 'settled' }],
    ['the viewer may not charge fees', FINANCE, {}],
  ])('SPK-PAY-004: canceling is not offered when %s', async (_why, actions, over) => {
    const app = createTestApp({
      routes: routes(actions, { 'GET /obligations/{id}': ok(team(over)) }),
    });
    render(app.at(`/finance/obligations/${OBLIGATION_ID}`));
    await screen.findByRole('heading', { name: 'Payment attempts' });
    expect(screen.queryByRole('button', { name: 'Cancel the fee' })).toBeNull();
  });
});
