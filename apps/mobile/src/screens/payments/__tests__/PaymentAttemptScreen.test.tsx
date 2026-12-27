/**
 * SCR-C-34 one payment attempt (SPK-PAY-007, SPK-PAY-008, SPK-UX-004, SPK-UX-008, §4.10): its
 * state in the journeys.md words with "Check again" for an unresolved one, its refunds with their
 * own states, links to what it paid for, and the not-available and error states.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { formatInstant } from '../../../features/money/format';
import {
  IDS,
  accountRoutes,
  createRouterMock,
  inDays,
} from '../../../features/money/testing/fixtures';
import { LIST_IDS, paymentDetail, refund } from '../../../features/money/testing/list-fixtures';
import {
  createMoneyTestApp as createTestApp,
  settleApps,
} from '../../../features/money/testing/money-test-app';
import { PaymentAttemptScreen } from '../PaymentAttemptScreen';
import { paymentConfiguration } from '../../../testing/test-app';
import { openSupportDetails } from '../../../testing/ui-surfaces';

const mockRouter = createRouterMock();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
}));

function renderPayment(handler: FakeHandler) {
  const app = createTestApp({ routes: { ...accountRoutes(), 'GET /payments/{id}': handler } });
  render(<PaymentAttemptScreen paymentId={IDS.attempt} />, { wrapper: app.wrapper });
  return app;
}

describe('SCR-C-34 PaymentAttemptScreen', () => {
  afterEach(settleApps);
  beforeEach(() => mockRouter.push.mockClear());

  it('shows a received payment with its amount, payer and what it paid for', async () => {
    renderPayment({ status: 200, body: paymentDetail() });
    expect(await screen.findByLabelText('Payment received')).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Balance payment' })).toBeOnTheScreen();
    expect(screen.getByLabelText('Amount: $40.00')).toBeOnTheScreen();
    expect(await screen.findByLabelText('Payer: You')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Check again' })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Open the amount due' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/payments/${IDS.obligation}`);
    fireEvent.press(screen.getByRole('button', { name: 'Open the order' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/payments/order/${IDS.order}`);
    // What can still be refunded is a finance figure, not shown to the customer.
    expect(screen.queryByText(/refundable/i)).toBeNull();
  });

  it('SPK-PAY-007: an unknown outcome says "Do not pay again"; "Check again" reads it again, never pays', async () => {
    let status = 'unknown';
    const app = renderPayment(() =>
      fakeResponse(
        200,
        paymentDetail({
          status,
          unknownSince: inDays(-1),
          resolvedAt: status === 'unknown' ? null : inDays(0),
        }),
      ),
    );
    expect(
      await screen.findByLabelText('Payment outcome being confirmed. Do not pay again.'),
    ).toBeOnTheScreen();
    expect(
      screen.getByText(new RegExp(`waiting since ${formatInstant(inDays(-1))}`)),
    ).toBeOnTheScreen();
    await waitFor(() => expect(app.queryClient.isFetching()).toBe(0));
    status = 'succeeded';
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    });
    expect(await screen.findByLabelText('Payment received')).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.method !== 'GET')).toHaveLength(0);
  });

  it('SPK-UX-004: "Payment processing" is its own state with "Check again"', async () => {
    renderPayment({ status: 200, body: paymentDetail({ status: 'processing', resolvedAt: null }) });
    expect(await screen.findByLabelText('Payment processing')).toBeOnTheScreen();
    expect(
      screen.getByText(/still working on this payment\. Do not pay again\./),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeOnTheScreen();
  });

  it('SPK-PAY-007, §4.11: the payer’s bank asks them to confirm: the bank’s page opens, and the API says what became of the payment', async () => {
    const opened: string[] = [];
    let settled = false;
    const waiting = () =>
      paymentDetail({
        status: 'action_required',
        waitingFor: 'bank',
        actionRequired: { type: 'authenticate', url: 'https://bank.example.test/confirm/1' },
        resolvedAt: null,
      });
    const app = createTestApp({
      cardEntry: {
        open: (url) => {
          opened.push(url);
          settled = true;
          return Promise.resolve('returned');
        },
      },
      routes: {
        ...accountRoutes(),
        'GET /payment-configuration': paymentConfiguration('page'),
        'GET /payments/{id}': () => fakeResponse(200, settled ? paymentDetail() : waiting()),
        'POST /payments/{id}/check': () => fakeResponse(201, paymentDetail()),
      },
    });
    render(<PaymentAttemptScreen paymentId={IDS.attempt} />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Payment needs your action')).toBeOnTheScreen();
    const authenticate = await screen.findByRole('button', { name: 'Authenticate with your bank' });
    await waitFor(() => expect(authenticate).toBeEnabled());
    fireEvent.press(authenticate);
    expect(await screen.findByLabelText('Payment received')).toBeOnTheScreen();
    expect(opened).toEqual(['https://bank.example.test/confirm/1']);
    expect(app.fake.requests.filter((r) => r.route === '/payments/{id}/check')).toHaveLength(1);
  });

  it('SPK-PAY-007 (§4.10): someone else who may see the payment reads what it waits for, without a button to do it', async () => {
    const app = createTestApp({
      routes: {
        ...accountRoutes(),
        'GET /payment-configuration': paymentConfiguration('page'),
        'GET /payments/{id}': {
          status: 200,
          body: paymentDetail({
            status: 'action_required',
            waitingFor: 'card_page',
            resolvedAt: null,
          }),
        },
      },
    });
    render(<PaymentAttemptScreen paymentId={IDS.attempt} />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('card-step-other')).toHaveTextContent(
      /Waiting for the person who is paying to enter their card/,
    );
    expect(screen.queryByTestId('card-step-open')).toBeNull();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeOnTheScreen();
  });

  it('SPK-PAY-008: refunds show their own states; one being confirmed is never "Refunded"', async () => {
    renderPayment({
      status: 200,
      body: paymentDetail({
        refunds: [
          refund(),
          refund({ id: LIST_IDS.refundUnknown, status: 'unknown', amountMinor: 500 }),
        ],
      }),
    });
    const refunds = await screen.findByTestId('payment-refunds');
    expect(
      within(refunds).getByLabelText(
        `Refund of $10.00, Requested ${formatInstant(inDays(-2))}, Refunded`,
      ),
    ).toBeOnTheScreen();
    expect(
      within(refunds).getByLabelText(
        `Refund of $5.00, Requested ${formatInstant(inDays(-2))}, Refund outcome being confirmed`,
      ),
    ).toBeOnTheScreen();
    expect(within(refunds).getByText(/checked by the facility/)).toBeOnTheScreen();
  });

  it('R4-PROVIDER-OUTCOMES-02: a refund the provider reversed after success says it did not go through, never "Refunded"', async () => {
    renderPayment({
      status: 200,
      body: paymentDetail({
        refunds: [refund({ reversedAt: inDays(-1) })],
      }),
    });
    const refunds = await screen.findByTestId('payment-refunds');
    expect(
      within(refunds).getByLabelText(
        `Refund of $10.00, Requested ${formatInstant(inDays(-2))}, Refund did not go through. The facility will contact you.`,
      ),
    ).toBeOnTheScreen();
    expect(within(refunds).queryByText('Refunded')).toBeNull();
  });

  it('SPK-PAY-004: a contribution payment links to the contribution, never to the team obligation a player may not read', async () => {
    // The API always stores the team obligation on a contribution attempt (0600 check constraint).
    renderPayment({
      status: 200,
      body: paymentDetail({
        purpose: 'contribution',
        obligationId: LIST_IDS.teamObligation,
        orderId: null,
        contributionRequestId: LIST_IDS.contribution,
      }),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Open your share' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/team/contribution/${LIST_IDS.contribution}`);
    expect(screen.queryByRole('button', { name: 'Open the amount due' })).toBeNull();
  });

  it('links a checkout payment to its registration and its order', async () => {
    renderPayment({
      status: 200,
      body: paymentDetail({ purpose: 'checkout', checkoutId: LIST_IDS.checkout }),
    });
    fireEvent.press(await screen.findByRole('button', { name: 'Open the registration' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/registration/outcome/${LIST_IDS.checkout}`);
    fireEvent.press(screen.getByRole('button', { name: 'Open the order' }));
    expect(mockRouter.push).toHaveBeenCalledWith(`/payments/order/${IDS.order}`);
  });

  it('SPK-UX-010: a created attempt reads "Payment processing" and asks nothing (no DEC-019 step)', async () => {
    renderPayment({ status: 200, body: paymentDetail({ status: 'created', resolvedAt: null }) });
    expect(await screen.findByTestId('payment-status')).toHaveProp(
      'accessibilityLabel',
      'Payment processing',
    );
    expect(screen.queryByLabelText('Payment needs your action')).toBeNull();
    expect(
      screen.queryByLabelText(
        'Completing the payment provider’s step in the app. Pay at the front desk for now.',
      ),
    ).toBeNull();
    expect(
      screen.getByText(/still working on this payment\. Do not pay again\./),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeOnTheScreen();
  });

  it('SPK-PAY-006, SPK-PAY-005: a payment settling here also reads the installments and credits again', async () => {
    let status = 'unknown';
    const app = renderPayment(() =>
      fakeResponse(
        200,
        paymentDetail({ status, resolvedAt: status === 'unknown' ? null : inDays(0) }),
      ),
    );
    const planKey = ['api', '/installment-plans/{id}', { id: IDS.plan }, null];
    const creditsKey = ['api', '/credits', null, { ownerPersonId: IDS.self, limit: 50 }];
    app.queryClient.setQueryData(planKey, { data: {} });
    app.queryClient.setQueryData(creditsKey, { data: {} });
    expect(
      await screen.findByLabelText('Payment outcome being confirmed. Do not pay again.'),
    ).toBeOnTheScreen();
    await waitFor(() => expect(app.queryClient.isFetching()).toBe(0));
    expect(app.queryClient.getQueryState(planKey)?.isInvalidated).toBe(false);
    status = 'succeeded';
    await act(async () => {
      fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    });
    expect(await screen.findByLabelText('Payment received')).toBeOnTheScreen();
    await waitFor(() => expect(app.queryClient.getQueryState(planKey)?.isInvalidated).toBe(true));
    expect(app.queryClient.getQueryState(creditsKey)?.isInvalidated).toBe(true);
  });

  it('§4.10: a payment this account may not see reads "Not available" with no detail', async () => {
    renderPayment(() =>
      fakeResponse(404, apiErrorBody('NOT_FOUND', { nextAction: 'verify_reference' })),
    );
    expect(await screen.findByLabelText('Not available')).toBeOnTheScreen();
    expect(screen.queryByText(/\$40\.00|NOT_FOUND/)).toBeNull();
  });

  it('shows the API error code and reference with "Try again"', async () => {
    let calls = 0;
    renderPayment(() => {
      calls += 1;
      return calls === 1
        ? fakeResponse(500, apiErrorBody('INTERNAL_ERROR', { correlationId: 'corr-pay' }))
        : fakeResponse(200, paymentDetail());
    });
    await openSupportDetails(screen);
    expect(await screen.findByText('Error code: INTERNAL_ERROR')).toBeOnTheScreen();
    expect(await screen.findByText('Reference: corr-pay')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByLabelText('Payment received')).toBeOnTheScreen());
  });

  it('§4.15: offline keeps the payment with its age and disables "Check again"', async () => {
    const app = renderPayment({
      status: 200,
      body: paymentDetail({ status: 'unknown', resolvedAt: null }),
    });
    expect(await screen.findByRole('button', { name: 'Check again' })).toBeOnTheScreen();
    act(() => app.sources.setReachable(false));
    expect(screen.getAllByText(/^Showing information from/).length).toBeGreaterThan(0);
    expect(
      screen.getByLabelText('Payment outcome being confirmed. Do not pay again.'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeDisabled();
  });
});
