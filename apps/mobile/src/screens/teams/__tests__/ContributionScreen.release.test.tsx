/**
 * SCR-C-25 a player's own contribution in a release build: while the API takes no card (DEC-019,
 * Technical lead/account owners) the line says to pay at the front desk; a payment already on its
 * way for the line is still shown with "Do not pay again" (SPK-PAY-007). Where the API takes cards,
 * a share is paid on the provider's own page like any other payment.
 */
import { fakeResponse } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { IDS, contributionRequest, paymentAttempt } from '../../../features/teams/testing/fixtures';
import { createTeamsTestApp } from '../../../features/teams/testing/teams-test-app';
import { ContributionScreen } from '../ContributionScreen';
import { TEST_PAGE_ORIGIN, paymentConfiguration } from '../../../testing/test-app';
import { openSupportDetails } from '../../../testing/ui-surfaces';

// Release bundles drop the development module (`__DEV__` is false); stand in for that here.
jest.mock('../../../features/teams/dev', () => ({ DEV_CONTRIBUTION_PAYMENT_METHODS: null }));
jest.mock('../../../features/money/dev', () => ({
  DevPaymentMethodPicker: null,
  DEV_PAYMENT_METHODS: null,
  DEV_PAYMENT_CAPTIONS: null,
  DEV_CARD_SETUPS: null,
}));

describe('SCR-C-25 ContributionScreen (release build)', () => {
  it('DEC-019: shows the pending decision and, above it, a payment on its way for this line', async () => {
    const app = createTeamsTestApp({
      routes: {
        'GET /contribution-requests/{id}': { status: 200, body: contributionRequest() },
        'GET /me/payments': {
          status: 200,
          body: { items: [paymentAttempt({ status: 'processing' })], nextCursor: null },
        },
      },
    });
    render(<ContributionScreen requestId={IDS.contribution} />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('contribution-live-attempt')).toBeOnTheScreen();
    expect(screen.getByLabelText('Payment processing')).toBeOnTheScreen();
    expect(
      screen.getByLabelText(
        "Paying in the app isn't available yet. Pay at the front desk for now.",
      ),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText('Decision: DEC-019')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: /^Pay / })).toBeNull();
    await app.settle();
  });

  it('SPK-PAY-004, SPK-PAY-007: a share is paid on the provider’s page, and only the API’s answer says it was', async () => {
    const page = `${TEST_PAGE_ORIGIN}/p/share-1`;
    const opened: string[] = [];
    let paid = false;
    const waiting = paymentAttempt({
      status: 'action_required',
      waitingFor: 'card_page',
      actionRequired: { type: 'hosted_page', url: page },
      resolvedAt: null,
    });
    const app = createTeamsTestApp({
      cardEntry: {
        open: (url) => {
          opened.push(url);
          return Promise.resolve('returned');
        },
      },
      routes: {
        'GET /payment-configuration': paymentConfiguration('page'),
        'GET /contribution-requests/{id}': { status: 200, body: contributionRequest() },
        'GET /me/payments': { status: 200, body: { items: [], nextCursor: null } },
        'GET /payments/{id}': () =>
          fakeResponse(200, {
            ...(paid ? paymentAttempt() : waiting),
            refundableMinor: 0,
            refunds: [],
          }),
        'POST /contribution-requests/{id}/pay': () =>
          fakeResponse(201, {
            payment: waiting,
            receipt: null,
            obligation: contributionRequest().obligation,
            overpaymentCreditId: null,
          }),
        'POST /payments/{id}/check': () => {
          paid = true;
          return fakeResponse(201, { ...paymentAttempt(), refundableMinor: 0, refunds: [] });
        },
      },
    });
    render(<ContributionScreen requestId={IDS.contribution} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('radio', { name: 'Credit or debit card' })).toBeChecked();
    fireEvent.press(screen.getByRole('button', { name: /^Pay \$/ }));
    await waitFor(() => expect(opened).toEqual([page]));
    expect(await screen.findByLabelText('Paid')).toBeOnTheScreen();
    expect(
      app.fake.requests.find((r) => r.route === '/contribution-requests/{id}/pay')?.body,
    ).toEqual({ cardPage: true });
    await app.settle();
  });
});
