/**
 * Registering with a card on the payment provider's own page, as a build families install does it
 * (SPK-PAY-007, SPK-PAY-017 **Proposed**, SPK-PAY-006, §4.11, DEC-019): Review offers the same ways
 * to pay as the Pay sheet; the outcome screen opens the page and only the API's answer completes
 * the registration; a place whose page was closed can be paid again; a booking paid in parts lists
 * its later payments and charges a saved card.
 */
import { fakeResponse, type FakeHandler, type FakeRequest } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { takeStarted, type CardEntry } from '../../../features/money/cards/card-entry';
import { savedMethod } from '../../../features/money/testing/fixtures';
import {
  IDS,
  basket,
  checkout,
  familyRoutes,
  inMinutes,
  line,
  offering,
  operation,
  payment,
  quote,
} from '../../../features/registration/testing/fixtures';
import {
  createRegistrationTestApp,
  createRouterMock,
} from '../../../features/registration/testing/registration-test-app';
import { TEST_PAGE_ORIGIN, mePermissions, paymentConfiguration } from '../../../testing/test-app';
import { CheckoutOutcomeScreen } from '../CheckoutOutcomeScreen';
import { ReviewScreen } from '../ReviewScreen';

// Release bundles drop the development modules (`__DEV__` is false); stand in for that here.
jest.mock('../../../features/money/dev', () => ({
  DevPaymentMethodPicker: null,
  DEV_PAYMENT_METHODS: null,
  DEV_PAYMENT_CAPTIONS: null,
  DEV_CARD_SETUPS: null,
}));
jest.mock('../../../features/registration/dev', () => ({ DevPaymentMethodPicker: null }));

const mockRouter = createRouterMock();
const mockNavigation = { addListener: jest.fn(() => () => undefined), dispatch: jest.fn() };
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
  useNavigation: () => mockNavigation,
}));

const PAGE = `${TEST_PAGE_ORIGIN}/p/session-1`;
const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const EMPTY = { status: 200, body: { items: [], nextCursor: null } };

const waiting = () =>
  checkout({
    status: 'awaiting_payment',
    receipt: null,
    enrollmentIds: [],
    completedAt: null,
    nextAction: 'complete_payment_action',
    payment: payment({
      status: 'action_required',
      waitingFor: 'card_page',
      actionRequired: { type: 'hosted_page', url: PAGE, expiresAt: inMinutes(30) },
      evidenceSource: null,
      resolvedAt: null,
    }),
  });

function scriptedBrowser() {
  const opened: string[] = [];
  const entry: CardEntry = {
    open: (url) => {
      opened.push(url);
      return Promise.resolve('returned');
    },
  };
  return { opened, entry };
}

function reviewRoutes(extra: Record<string, FakeHandler | { status: number; body: unknown }> = {}) {
  return {
    ...familyRoutes(),
    'GET /payment-configuration': paymentConfiguration('page'),
    'GET /baskets/{id}': {
      status: 200,
      body: basket({
        status: 'held',
        holdExpiresAt: inMinutes(15),
        lines: [
          line({
            outcome: 'held',
            policies: {
              eligibilityPolicyVersionId: null,
              cancellationPolicyVersionId: null,
              requiredFormPolicyVersionIds: [],
              approvalPolicyVersionId: null,
            },
          }),
        ],
      }),
    },
    'GET /offerings/{id}': {
      status: 200,
      body: offering({ requiredFormPolicyVersionIds: [] }),
    },
    'GET /acknowledgments': { status: 200, body: [] },
    'GET /me/registration-checkouts': EMPTY,
    'POST /registration-quotes': { status: 201, body: quote() },
    ...extra,
  } as never;
}

const posts = (app: { fake: { requests: FakeRequest[] } }, route: string) =>
  app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);

beforeEach(() => {
  mockRouter.replace.mockClear();
  // "Pay" on Review leaves its payment to the outcome screen; each test starts without one.
  takeStarted(IDS.payment);
});

describe('Review with a card (SPK-PAY-007, M 1f)', () => {
  it('offers "Credit or debit card" and asks the API for the provider’s page, never for a card', async () => {
    const app = createRegistrationTestApp({
      routes: reviewRoutes({ 'POST /registration-checkouts': { status: 201, body: waiting() } }),
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    const method = await screen.findByTestId('review-method');
    expect(within(method).getByText('Credit or debit card')).toBeOnTheScreen();
    expect(within(method).getByText('You enter it on a secure payment page')).toBeOnTheScreen();
    const pay = await screen.findByRole('button', { name: 'Pay $226.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(`/registration/outcome/${IDS.checkout}`),
    );
    expect(posts(app, '/registration-checkouts').map((r) => r.body)).toEqual([
      {
        quoteId: IDS.quote,
        payment: { method: 'card_page' },
        authorizeFutureInstallments: false,
      },
    ]);
  });

  it('SPK-PAY-017: with saved cards on, the default card is chosen and the page is the other choice', async () => {
    const app = createRegistrationTestApp({
      routes: reviewRoutes({
        'GET /me/permissions': mePermissions({ enabled: ['saved_payment_methods'] }),
        'GET /me/payment-methods': { status: 200, body: { items: [savedMethod({ id: VISA })] } },
        'POST /registration-checkouts': { status: 201, body: checkout() },
      }),
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    const method = await screen.findByTestId('review-method');
    expect(await within(method).findByText('Visa ending 4242')).toBeOnTheScreen();
    fireEvent.press(within(method).getByRole('button', { name: 'Change' }));
    expect(
      within(method)
        .getAllByRole('radio')
        .map((r) => r.props.accessibilityLabel as string),
    ).toEqual(['Visa ending 4242', 'Credit or debit card']);
    const pay = await screen.findByRole('button', { name: 'Pay $226.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    await waitFor(() => expect(posts(app, '/registration-checkouts')).toHaveLength(1));
    expect(posts(app, '/registration-checkouts')[0]?.body).toMatchObject({
      payment: { method: 'saved', paymentMethodId: VISA },
    });
  });

  it('DEC-019: while the API takes no card there is no way to pay here, and no card is mentioned', async () => {
    const app = createRegistrationTestApp({
      routes: reviewRoutes({ 'GET /payment-configuration': paymentConfiguration('none') }),
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    await screen.findByTestId('review-total');
    expect(screen.queryByTestId('review-method')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Pay \$/ })).toBeNull();
  });
});

describe('a booking paid in parts (SPK-PAY-006, SPK-PAY-018)', () => {
  const parts = quote({
    paymentPlan: 'installments',
    dueNowMinor: 5000,
    futureObligations: [{ sequence: 2, amountMinor: 17600, dueAt: '2026-11-20T18:00:00.000Z' }],
  });

  it('lists the later payment, charges a saved card only, and paying agrees to it', async () => {
    const app = createRegistrationTestApp({
      routes: reviewRoutes({
        'GET /me/permissions': mePermissions({ enabled: ['saved_payment_methods'] }),
        'GET /me/payment-methods': { status: 200, body: { items: [savedMethod({ id: VISA })] } },
        'POST /registration-quotes': { status: 201, body: parts },
        'POST /registration-checkouts': { status: 201, body: checkout() },
      }),
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    const box = await screen.findByTestId('review-parts');
    expect(box).toHaveTextContent(/\$50\.00/);
    expect(box).toHaveTextContent(/Nov 20/);
    expect(box).toHaveTextContent(/\$176\.00/);
    await waitFor(() =>
      expect(box).toHaveTextContent(
        /Paying today agrees that Visa ending 4242 is charged on those dates\./,
      ),
    );
    const method = screen.getByTestId('review-method');
    fireEvent.press(within(method).getByRole('button', { name: 'Change' }));
    // The page takes a card for one payment only, so it is not offered here.
    expect(within(method).queryByRole('radio', { name: 'Credit or debit card' })).toBeNull();
    const pay = await screen.findByRole('button', { name: 'Pay $50.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    await waitFor(() => expect(posts(app, '/registration-checkouts')).toHaveLength(1));
    expect(posts(app, '/registration-checkouts')[0]?.body).toEqual({
      quoteId: IDS.quote,
      payment: { method: 'saved', paymentMethodId: VISA },
      authorizeFutureInstallments: true,
    });
  });

  it('says to pay at the front desk while cards cannot be saved here', async () => {
    const app = createRegistrationTestApp({
      routes: reviewRoutes({ 'POST /registration-quotes': { status: 201, body: parts } }),
    });
    render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('review-parts-desk')).toHaveTextContent(
      /Pay at the front desk\./,
    );
    expect(screen.queryByTestId('review-method')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Pay \$/ })).toBeNull();
  });
});

describe('the outcome of a card page (SPK-PAY-007, SPK-UX-001, §4.11)', () => {
  function outcomeRoutes(state: { now: ReturnType<typeof checkout> }, after: () => void) {
    return {
      ...familyRoutes(),
      'GET /payment-configuration': paymentConfiguration('page'),
      'GET /registration-checkouts/{id}': () => fakeResponse(200, state.now),
      'GET /operations/{id}': { status: 200, body: operation('running') },
      'GET /baskets/{id}': { status: 200, body: basket({ status: 'checking_out' }) },
      'GET /offerings/{id}': { status: 200, body: offering() },
      'GET /enrollments/{id}': { status: 404, body: {} },
      'POST /payments/{id}/check': () => {
        after();
        return fakeResponse(201, {
          ...(state.now.payment as object),
          refundableMinor: 0,
          refunds: [],
        });
      },
    } as never;
  }

  it('a payment that waits for its page is never shown as confirmed; coming back asks the API, which completes it', async () => {
    const browser = scriptedBrowser();
    const state = { now: waiting() };
    const app = createRegistrationTestApp({
      cardEntry: browser.entry,
      routes: outcomeRoutes(state, () => {
        state.now = checkout({ payment: payment() });
      }),
    });
    render(<CheckoutOutcomeScreen checkoutId={IDS.checkout} />, { wrapper: app.wrapper });
    const open = await screen.findByRole('button', { name: 'Open the payment page' });
    await waitFor(() => expect(open).toBeEnabled());
    expect(screen.queryByTestId('done-view')).toBeNull();
    expect(browser.opened).toEqual([]);
    fireEvent.press(open);
    await waitFor(() => expect(browser.opened).toEqual([PAGE]));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Open the payment page' })).not.toBeOnTheScreen(),
    );
    expect(posts(app, '/payments/{id}/check')).toHaveLength(1);
  });

  it('SPK-REG-006: a page that closed unpaid can be paid again while the place is still held, with the same choice of cards', async () => {
    const browser = scriptedBrowser();
    const failed = checkout({
      status: 'awaiting_payment',
      receipt: null,
      enrollmentIds: [],
      completedAt: null,
      nextAction: 'retry_payment',
      payment: payment({ status: 'canceled', evidenceSource: 'webhook' }),
    });
    const state = { now: failed };
    const app = createRegistrationTestApp({
      cardEntry: browser.entry,
      routes: {
        ...(outcomeRoutes(state, () => {
          state.now = checkout({ payment: payment() });
        }) as object),
        'POST /registration-checkouts/{id}/payments': () => {
          state.now = waiting();
          return fakeResponse(201, state.now);
        },
      } as never,
    });
    render(<CheckoutOutcomeScreen checkoutId={IDS.checkout} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('radio', { name: 'Credit or debit card' })).toBeChecked();
    fireEvent.press(screen.getByRole('button', { name: 'Try this payment method' }));
    // The page of the payment just started opens by itself.
    await waitFor(() => expect(browser.opened).toEqual([PAGE]));
    expect(posts(app, '/registration-checkouts/{id}/payments').map((r) => r.body)).toEqual([
      { cardPage: true },
    ]);
    await waitFor(() => expect(posts(app, '/payments/{id}/check')).toHaveLength(1));
  });
});
