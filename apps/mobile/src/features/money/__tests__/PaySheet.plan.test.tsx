/**
 * The Pay sheet's instalment choice (handoff M 2b "Pay in full / 3 × $40"; SPK-PAY-018
 * **Proposed**, PA-16, DEC-117; capability `pay_time_installments`). Deterministic: fake API, no
 * timers; the option, its amounts and its dates are the API's.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { feeOwedAgain, PaySheet, PLAN_NOT_SET_UP } from '../PaySheet';
import {
  installmentPlan,
  obligation,
  paymentAttempt,
  receipt,
  savedMethod,
} from '../testing/fixtures';

jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock('../../today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));

const FEE = '0192f1a0-0000-7000-8000-00000000b0b1';
const FIRST = '0192f1a0-0000-7000-8000-00000000b0c1';
const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const MASTERCARD = '0192f1a0-0000-7000-8000-00000000c4a2';

const totals = (minor: number) => ({
  amountMinor: minor,
  receivedMinor: 0,
  allocatedMinor: 0,
  remainingMinor: minor,
  excessMinor: 0,
  currency: 'USD',
});
const fee = obligation({
  id: FEE,
  description: 'Spring Rec League',
  orderId: null,
  source: { kind: 'manual', id: null },
  totals: totals(12000),
});
const firstInstalment = obligation({
  id: FIRST,
  description: 'Spring Rec League · 1 of 3',
  orderId: null,
  totals: totals(4000),
});
const visa = savedMethod({ id: VISA });
const mastercard = savedMethod({
  id: MASTERCARD,
  brand: 'mastercard',
  last4: '8810',
  expMonth: 2,
  expYear: 2027,
  isDefault: false,
});
const offered = {
  obligationId: FEE,
  available: true,
  reason: null,
  option: {
    count: 3,
    intervalDays: 30,
    currency: 'USD',
    totalMinor: 12000,
    schedule: [
      { sequence: 1, dueAt: '2026-10-24T19:00:00.000Z', amountMinor: 4000 },
      { sequence: 2, dueAt: '2026-11-23T20:00:00.000Z', amountMinor: 4000 },
      { sequence: 3, dueAt: '2026-12-23T20:00:00.000Z', amountMinor: 4000 },
    ],
  },
};

const chosen =
  (status: 'succeeded' | 'failed'): FakeHandler =>
  () =>
    fakeResponse(201, {
      plan: installmentPlan({ orderId: null, sourceObligationId: FEE, paymentMethodId: VISA }),
      firstPayment: {
        payment: paymentAttempt({
          status,
          failureReason: status === 'failed' ? 'card_declined' : null,
          amountMinor: 4000,
          obligationId: FIRST,
          paymentMethodId: VISA,
        }),
        receipt:
          status === 'succeeded' ? receipt({ amountMinor: 4000, allocatedMinor: 4000 }) : null,
        obligation:
          status === 'succeeded' ? { ...firstInstalment, status: 'settled' } : firstInstalment,
        overpaymentCreditId: null,
      },
    });

function renderSheet(
  routes: Record<string, FakeHandler | { status: number; body: unknown }>,
  enabled: string[] = ['saved_payment_methods', 'pay_time_installments'],
) {
  const onPaid = jest.fn();
  const app = createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({ enabled: enabled as never }),
      'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
      'GET /obligations/{id}/installment-options': { status: 200, body: offered },
      ...routes,
    } as never,
  });
  render(
    <PaySheet
      open
      onClose={jest.fn()}
      obligation={fee as never}
      subtitle="Maya · due Fri, Nov 27"
      onPaid={onPaid}
    />,
    { wrapper: app.wrapper },
  );
  return { app, onPaid };
}

describe('Pay sheet: instalments chosen when paying (SPK-PAY-018 Proposed, PA-16)', () => {
  it('M 2b: "3 × $40" switches the amount, the label and the button, shows the later charges, and one command makes the plan and pays the first part', async () => {
    const { app, onPaid } = renderSheet({
      'POST /obligations/{id}/installment-plan': chosen('succeeded'),
    });
    const sheet = await screen.findByTestId('pay-sheet');
    const plan = await within(sheet).findByTestId('pay-plan');
    expect(
      within(plan).getByRole('radio', { name: 'Pay in full', checked: true }),
    ).toBeOnTheScreen();
    expect(within(sheet).getByLabelText('Amount due $120.00')).toBeOnTheScreen();
    fireEvent.press(within(plan).getByRole('radio', { name: '3 payments, Today, then 2 monthly' }));
    expect(within(sheet).getByLabelText('Today, then 2 monthly $40.00')).toBeOnTheScreen();
    // The later charges with their dates and amounts, and what paying agrees to.
    const schedule = within(sheet).getByTestId('pay-plan-schedule');
    expect(schedule).toHaveTextContent(/Nov 23\$40\.00Dec 23\$40\.00/u);
    expect(schedule).toHaveTextContent(
      /Paying today agrees that Visa ending 4242 is charged on those dates\./u,
    );
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $40.00 today' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    expect(onPaid.mock.calls[0][0].payment).toMatchObject({
      amountMinor: 4000,
      status: 'succeeded',
    });
    const post = app.fake.requests.find((r) => r.route === '/obligations/{id}/installment-plan');
    // No amount and no date are sent: the plan is the API's.
    expect(post?.body).toEqual({
      count: 3,
      paymentMethodId: VISA,
      authorizeFutureInstallments: true,
    });
    expect(post?.params.id).toBe(FEE);
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
    expect(app.fake.requests.some((r) => r.route === '/obligations/{id}/payments')).toBe(false);
  });

  it('M 2b: back on "Pay in full" the fee is paid whole with the ordinary command', async () => {
    const { app, onPaid } = renderSheet({
      'POST /obligations/{id}/payments': () =>
        fakeResponse(201, {
          payment: paymentAttempt({ amountMinor: 12000, obligationId: FEE, paymentMethodId: VISA }),
          receipt: receipt({ amountMinor: 12000, allocatedMinor: 12000 }),
          obligation: { ...fee, status: 'settled' },
          overpaymentCreditId: null,
        }),
    });
    const sheet = await screen.findByTestId('pay-sheet');
    const plan = await within(sheet).findByTestId('pay-plan');
    fireEvent.press(within(plan).getByRole('radio', { name: '3 payments, Today, then 2 monthly' }));
    fireEvent.press(within(plan).getByRole('radio', { name: 'Pay in full' }));
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    expect(app.fake.requests.some((r) => r.route === '/obligations/{id}/installment-plan')).toBe(
      false,
    );
  });

  it('the control is hidden when the API offers no plan for the fee, and when the organization does not use plans', async () => {
    renderSheet({
      'GET /obligations/{id}/installment-options': {
        status: 200,
        body: { obligationId: FEE, available: false, reason: 'amount_too_small', option: null },
      },
    });
    const sheet = await screen.findByTestId('pay-sheet');
    await within(sheet).findByText('Visa ending 4242');
    expect(within(sheet).queryByTestId('pay-plan')).toBeNull();
  });

  it('capability off: the options are never read and no plan is offered', async () => {
    const { app } = renderSheet({}, ['saved_payment_methods']);
    const sheet = await screen.findByTestId('pay-sheet');
    await within(sheet).findByText('Visa ending 4242');
    expect(within(sheet).queryByTestId('pay-plan')).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/obligations/{id}/installment-options')).toBe(
      false,
    );
  });

  it('M 3b: when the API keeps the plan after a declined first charge (money already on it), the sheet pays its first part with the next card, never making a second plan', async () => {
    const { app, onPaid } = renderSheet({
      'POST /obligations/{id}/installment-plan': chosen('failed'),
      'POST /obligations/{id}/payments': () =>
        fakeResponse(201, {
          payment: paymentAttempt({
            amountMinor: 4000,
            obligationId: FIRST,
            paymentMethodId: MASTERCARD,
          }),
          receipt: receipt({ amountMinor: 4000, allocatedMinor: 4000 }),
          obligation: { ...firstInstalment, status: 'settled' },
          overpaymentCreditId: null,
        }),
    });
    const sheet = await screen.findByTestId('pay-sheet');
    const plan = await within(sheet).findByTestId('pay-plan');
    fireEvent.press(within(plan).getByRole('radio', { name: '3 payments, Today, then 2 monthly' }));
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $40.00 today' }));
    expect(await within(sheet).findByTestId('pay-declined')).toHaveTextContent(
      /^You weren't charged\./u,
    );
    expect(within(sheet).getByTestId('pay-plan-made')).toBeOnTheScreen();
    // The plan was made: the choice is gone, and the amount is the first part's.
    expect(within(sheet).queryByTestId('pay-plan')).toBeNull();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $40.00 with 8810' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    const pay = app.fake.requests.find((r) => r.route === '/obligations/{id}/payments');
    expect(pay?.params.id).toBe(FIRST);
    expect(pay?.body).toEqual({ paymentMethodId: MASTERCARD });
    expect(
      app.fake.requests.filter((r) => r.route === '/obligations/{id}/installment-plan'),
    ).toHaveLength(1);
  });

  it('SPK-PAY-018 (family walkthrough issue 32): a declined first charge undid the plan, so the sheet says no plan was set up and pays the fee owed again in full with the next card, never the closed plan', async () => {
    const RESTORED = '0192f1a0-0000-7000-8000-00000000b0b2';
    const restored = obligation({
      id: RESTORED,
      description: 'Spring Rec League',
      orderId: null,
      source: { kind: 'manual', id: null },
      dueAt: fee.dueAt,
      totals: totals(12000),
    });
    const { app, onPaid } = renderSheet({
      'POST /obligations/{id}/installment-plan': () =>
        fakeResponse(201, {
          plan: installmentPlan({
            orderId: null,
            sourceObligationId: FEE,
            paymentMethodId: VISA,
            status: 'canceled',
            outstandingMinor: 0,
          }),
          firstPayment: {
            payment: paymentAttempt({
              status: 'failed',
              failureReason: 'card_declined',
              amountMinor: 4000,
              obligationId: FIRST,
              paymentMethodId: VISA,
            }),
            receipt: null,
            obligation: { ...firstInstalment, status: 'canceled', totals: totals(0) },
            overpaymentCreditId: null,
          },
        }),
      'GET /obligations': (req) =>
        fakeResponse(200, {
          items: req.query.status === 'open' ? [restored] : [],
          nextCursor: null,
        }),
      'POST /obligations/{id}/payments': () =>
        fakeResponse(201, {
          payment: paymentAttempt({
            amountMinor: 12000,
            obligationId: RESTORED,
            paymentMethodId: MASTERCARD,
          }),
          receipt: receipt({ amountMinor: 12000, allocatedMinor: 12000 }),
          obligation: { ...restored, status: 'settled' },
          overpaymentCreditId: null,
        }),
    });
    const sheet = await screen.findByTestId('pay-sheet');
    const plan = await within(sheet).findByTestId('pay-plan');
    fireEvent.press(within(plan).getByRole('radio', { name: '3 payments, Today, then 2 monthly' }));
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $40.00 today' }));
    expect(await within(sheet).findByTestId('pay-declined')).toHaveTextContent(
      /^You weren't charged\./u,
    );
    // Where they started: the whole fee, no plan, no "set up" claim, no plan choice.
    expect(
      within(within(sheet).getByTestId('pay-plan-undone')).getByText(PLAN_NOT_SET_UP),
    ).toBeOnTheScreen();
    expect(within(sheet).queryByTestId('pay-plan-made')).toBeNull();
    expect(within(sheet).queryByTestId('pay-plan')).toBeNull();
    expect(within(sheet).getByTestId('pay-amount')).toHaveTextContent('$120.00');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Pay $120.00 with 8810' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    const pay = app.fake.requests.find((r) => r.route === '/obligations/{id}/payments');
    expect(pay?.params.id).toBe(RESTORED);
    expect(pay?.body).toEqual({ paymentMethodId: MASTERCARD });
  });

  it('feeOwedAgain: the open balance made from the replaced fee, never another one', () => {
    const same = obligation({
      ...fee,
      id: '0192f1a0-0000-7000-8000-00000000b0b3',
      dueAt: fee.dueAt,
    });
    const other = obligation({
      ...fee,
      id: '0192f1a0-0000-7000-8000-00000000b0b4',
      description: 'Camp',
    });
    expect(feeOwedAgain(fee as never, [other, same] as never)?.id).toBe(same.id);
    expect(feeOwedAgain(fee as never, [fee, other] as never)).toBeNull();
  });
});
