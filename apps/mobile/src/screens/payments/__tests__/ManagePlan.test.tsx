/**
 * "Manage plan" (handoff M 4a: change card, pay off early; SPK-PAY-018 **Proposed**, PA-16,
 * DEC-117). Deterministic: fake API, no timers.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import {
  installment,
  installmentPlan,
  obligation,
  paymentAttempt,
  receipt,
  savedMethod,
} from '../../../features/money/testing/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { ManagePlanSheet, NOT_CHARGED_REST } from '../ManagePlanSheet';

jest.mock('../../../features/today/device-time-zone', () => ({
  deviceTimeZone: () => 'America/Los_Angeles',
}));

const PLAN = '0192f1a0-0000-7000-8000-00000000d1a1';
const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const MASTERCARD = '0192f1a0-0000-7000-8000-00000000c4a2';
const SECOND = '0192f1a0-0000-7000-8000-00000000b0c2';
const THIRD = '0192f1a0-0000-7000-8000-00000000b0c3';

const visa = savedMethod({ id: VISA, inUseByPlan: true });
const mastercard = savedMethod({
  id: MASTERCARD,
  brand: 'mastercard',
  last4: '8810',
  expMonth: 2,
  expYear: 2027,
  isDefault: false,
});
const plan = installmentPlan({
  id: PLAN,
  orderId: null,
  sourceObligationId: '0192f1a0-0000-7000-8000-00000000b0b1',
  paymentMethodId: VISA,
  totalMinor: 12000,
  outstandingMinor: 8000,
  revision: 4,
  installments: [
    installment(1, { status: 'paid', paidAt: '2026-10-24T19:00:00.000Z' }),
    installment(2, { obligationId: SECOND, dueAt: '2026-11-23T20:00:00.000Z' }),
    installment(3, { obligationId: THIRD, dueAt: '2026-12-23T20:00:00.000Z' }),
  ],
});

function renderSheet(routes: Record<string, FakeHandler | { status: number; body: unknown }>) {
  const app = createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({
        enabled: ['saved_payment_methods', 'pay_time_installments'],
      }),
      'GET /me/installment-plans': {
        status: 200,
        body: { items: [{ plan, description: 'Spring Rec League' }] },
      },
      'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
      ...routes,
    } as never,
  });
  render(<ManagePlanSheet open onClose={jest.fn()} />, { wrapper: app.wrapper });
  return app;
}

const paidAnswer =
  (status: 'succeeded' | 'failed'): FakeHandler =>
  (req) =>
    fakeResponse(201, {
      payment: paymentAttempt({
        status,
        failureReason: status === 'failed' ? 'card_declined' : null,
        amountMinor: 4000,
        obligationId: req.params.id,
        paymentMethodId: VISA,
      }),
      receipt: status === 'succeeded' ? receipt({ amountMinor: 4000, allocatedMinor: 4000 }) : null,
      obligation: obligation({
        id: req.params.id,
        status: status === 'succeeded' ? 'settled' : 'open',
      }),
      overpaymentCreditId: null,
    });

describe('M 4a Manage plan (SPK-PAY-018 Proposed, PA-16)', () => {
  it('shows what the plan pays for, what is left, each payment with its date and state, and the card it charges', async () => {
    renderSheet({});
    const card = await screen.findByTestId(`plan-${PLAN}`);
    expect(within(card).getByText('Spring Rec League')).toBeOnTheScreen();
    expect(within(card).getByText('1 of 3 paid · $80.00 left')).toBeOnTheScreen();
    expect(
      within(card).getByLabelText('Payment 2 of 3, $40.00, Nov 23, Scheduled'),
    ).toBeOnTheScreen();
    expect(within(card).getByLabelText('Payment 1 of 3, $40.00, Oct 24, Paid')).toBeOnTheScreen();
    expect(await within(card).findByText('Visa ending 4242')).toBeOnTheScreen();
  });

  it('Change card: another saved card, sent with the plan revision and the authorization of the later charges', async () => {
    const app = renderSheet({
      'POST /installment-plans/{id}/payment-method': {
        status: 201,
        body: { ...plan, paymentMethodId: MASTERCARD, revision: 5 },
      },
    });
    const card = await screen.findByTestId(`plan-${PLAN}`);
    await within(card).findByText('Visa ending 4242');
    fireEvent.press(within(card).getByRole('button', { name: 'Change card' }));
    expect(
      within(card).getByRole('radio', { name: 'Visa ending 4242', checked: true }),
    ).toBeOnTheScreen();
    fireEvent.press(within(card).getByRole('radio', { name: 'Mastercard ending 8810' }));
    expect(
      await within(card).findByText('The card for the payments still to come was changed.'),
    ).toBeOnTheScreen();
    const post = app.fake.requests.find(
      (r) => r.route === '/installment-plans/{id}/payment-method',
    );
    expect(post?.params.id).toBe(PLAN);
    expect(post?.body).toEqual({
      paymentMethodId: MASTERCARD,
      authorizeFutureInstallments: true,
      expectedRevision: 4,
    });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('Pay off early: each payment still to come is paid once, in order, with the plan card', async () => {
    const app = renderSheet({ 'POST /obligations/{id}/payments': paidAnswer('succeeded') });
    const card = await screen.findByTestId(`plan-${PLAN}`);
    await within(card).findByText('Visa ending 4242');
    fireEvent.press(within(card).getByRole('button', { name: 'Pay the rest now · $80.00' }));
    expect(await within(card).findByText('The plan is paid off.')).toBeOnTheScreen();
    const posts = app.fake.requests.filter((r) => r.route === '/obligations/{id}/payments');
    expect(posts.map((r) => r.params.id)).toEqual([SECOND, THIRD]);
    expect(posts.map((r) => r.body)).toEqual([
      { paymentMethodId: VISA },
      { paymentMethodId: VISA },
    ]);
    // One intent per payment: two different keys.
    expect(posts[0]?.headers['idempotency-key']).not.toBe(posts[1]?.headers['idempotency-key']);
  });

  it('Pay off early stops at a declined payment, says no money moved for it, and pays nothing after it', async () => {
    const app = renderSheet({ 'POST /obligations/{id}/payments': paidAnswer('failed') });
    const card = await screen.findByTestId(`plan-${PLAN}`);
    await within(card).findByText('Visa ending 4242');
    fireEvent.press(within(card).getByRole('button', { name: 'Pay the rest now · $80.00' }));
    const note = await within(card).findByTestId('plan-note');
    // Whether money moved comes first.
    expect(
      within(note).getByText(
        `${NOT_CHARGED_REST} Your bank said no to this card. Change the card, then try again.`,
      ),
    ).toBeOnTheScreen();
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/obligations/{id}/payments'),
      ).toHaveLength(1),
    );
  });

  it('no plan: says so and offers nothing to pay', async () => {
    renderSheet({ 'GET /me/installment-plans': { status: 200, body: { items: [] } } });
    expect(await screen.findByText('No payment plan')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: /Pay the rest/u })).toBeNull();
  });
});
