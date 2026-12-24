/**
 * Reserve and pay at the front desk in a release build (SPK-REG-006, SPK-PAY-012, SPK-REG-005,
 * SPK-SCHED-008): where the app cannot take a card, Review never ends without a next step. The
 * family sees until when the place is kept before reserving, gets a short code, finds it again in
 * the cart, "In progress" and the registrations list, and can give the place up.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { InProgressCard } from '../../../features/registration/InProgressCard';
import { credit } from '../../../features/money/testing/fixtures';
import { clearDrafts } from '../../../features/register/draft';
import { payByWords } from '../../../features/registration/desk-words';
import {
  IDS,
  basket,
  checkout,
  deskOption,
  deskReservation,
  familyRoutes,
  inMinutes,
  line,
  offering,
  page,
  quote,
  quoteLine,
} from '../../../features/registration/testing/fixtures';
import {
  createRegistrationTestApp,
  createRouterMock,
} from '../../../features/registration/testing/registration-test-app';
import { BasketScreen } from '../BasketScreen';
import { ReviewScreen } from '../ReviewScreen';

// Release bundles drop the development module (`__DEV__` is false); stand in for that here.
jest.mock('../../../features/money/dev', () => ({
  DevPaymentMethodPicker: null,
  DEV_PAYMENT_METHODS: null,
  DEV_PAYMENT_CAPTIONS: null,
  DEV_CARD_SETUPS: null,
}));

const mockRouter = createRouterMock();
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => mockRouter,
}));

const RESERVATION = deskReservation();
const PAY_BY = payByWords(RESERVATION.payBy, RESERVATION.facility.timezone);

function heldCart(overrides: Parameters<typeof basket>[0] = {}) {
  return basket({
    status: 'held',
    holdExpiresAt: inMinutes(10),
    lines: [
      line({
        outcome: 'held',
        policies: {
          eligibilityPolicyVersionId: null,
          cancellationPolicyVersionId: null,
          requiredFormPolicyVersionIds: [],
        },
      }),
    ],
    ...overrides,
  });
}

const RESERVED = heldCart({
  holdExpiresAt: RESERVATION.payBy,
  deskReservation: RESERVATION,
  revision: 4,
});

function routes(overrides: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    ...familyRoutes(),
    'GET /offerings/{id}': { status: 200, body: offering({ requiredFormPolicyVersionIds: [] }) },
    'GET /baskets/{id}': { status: 200, body: heldCart() },
    'GET /baskets/{id}/desk-reservation': { status: 200, body: deskOption() },
    'GET /acknowledgments': { status: 200, body: [] },
    'POST /registration-quotes': {
      status: 201,
      body: quote({
        lines: [quoteLine({ discounts: [], discountMinor: 0, totalMinor: 12500 })],
        discounts: [],
        totalMinor: 12500,
        dueNowMinor: 12500,
      }),
    },
    ...overrides,
  };
}

function renderReview(overrides: Record<string, FakeHandler> = {}) {
  const app = createRegistrationTestApp({ routes: routes(overrides) });
  render(<ReviewScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
  return app;
}

describe('Reserve and pay at the front desk (release build)', () => {
  beforeEach(() => {
    clearDrafts();
    mockRouter.replace.mockClear();
    mockRouter.push.mockClear();
  });

  it('SPK-REG-006, SPK-PAY-012: Review says until when the place is kept, reserves it with one key and opens the cart with the code', async () => {
    const app = renderReview({
      'POST /baskets/{id}/reserve-for-desk': { status: 200, body: RESERVED },
    });
    // The terms come first, on the facility's clock, with what can be paid with.
    const terms = await screen.findByTestId('desk-terms');
    expect(within(terms).getByText(`Pay at the front desk by ${PAY_BY}`)).toBeOnTheScreen();
    expect(within(terms).getByText(/card, cash or check/)).toBeOnTheScreen();
    expect(screen.queryByTestId('review-pay')).toBeNull();
    const reserve = screen.getByRole('button', { name: 'Reserve and pay at the desk' });
    await waitFor(() => expect(reserve).toBeEnabled());
    // SPK-REG-011: a reserved place needs its waivers, so what to sign is asked again.
    const waivers = ['api', '/people/{id}/waivers', { id: 'reserved' }, null];
    app.queryClient.setQueryData(waivers, { personId: 'reserved', waivers: [] });
    fireEvent.press(reserve);
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(`/registration/basket/${IDS.basket}`),
    );
    expect(app.queryClient.getQueryState(waivers)?.isInvalidated).toBe(true);
    const sent = app.fake.requests.filter((r) => r.route === '/baskets/{id}/reserve-for-desk');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ expectedRevision: 3 });
    expect(sent[0]?.headers['idempotency-key']).toBeTruthy();
  });

  it('SPK-PAY-009: a credit that covers everything confirms the registration in the app, with nothing to pay at the desk', async () => {
    const app = renderReview({
      'GET /credits': {
        status: 200,
        body: { items: [credit({ remainingMinor: 20000 })], nextCursor: null },
      },
      'POST /registration-quotes': {
        status: 201,
        body: quote({
          lines: [quoteLine({ discounts: [], discountMinor: 0, totalMinor: 12500 })],
          discounts: [],
          totalMinor: 12500,
          creditsAppliedMinor: 12500,
          dueNowMinor: 0,
        }),
      },
      'POST /registration-checkouts': { status: 201, body: checkout() },
    });
    const confirm = await screen.findByRole('button', { name: 'Confirm registration' });
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(screen.queryByTestId('review-reserve')).toBeNull();
    fireEvent.press(confirm);
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/registration-checkouts')).toBe(true),
    );
    expect(app.fake.requests.find((r) => r.route === '/registration-checkouts')?.body).toEqual({
      quoteId: IDS.quote,
      authorizeFutureInstallments: false,
    });
  });

  it('SPK-REG-006: a refusal from the API is said in its words and no dead button is left', async () => {
    renderReview({
      'GET /baskets/{id}/desk-reservation': {
        status: 200,
        body: deskOption({
          available: false,
          refusal: 'booking',
          message: 'A rental or party cannot be reserved this way. Ask the front desk.',
          payBy: null,
          facility: null,
        }),
      },
    });
    expect(
      within(await screen.findByTestId('desk-refused')).getByText(
        'A rental or party cannot be reserved this way. Ask the front desk.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Reserve and pay at the desk' })).toBeNull();
  });

  it('SPK-REG-011: a form still to sign keeps the reserve button off and says why', async () => {
    renderReview({
      'GET /baskets/{id}': {
        status: 200,
        body: basket({ lines: [line({ outcome: 'pending' })], status: 'open' }),
      },
      'POST /baskets/{id}/hold': () => fakeResponse(409, apiErrorBody('MISSING_ACKNOWLEDGMENT')),
    });
    expect(await screen.findByText('Sign the forms above to reserve.')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Reserve and pay at the desk' })).toBeDisabled();
  });

  it('SPK-REG-006: a reserve that was refused because the place lapsed shows the reason instead of "try again"', async () => {
    let lapsed = false;
    renderReview({
      'GET /baskets/{id}/desk-reservation': () =>
        fakeResponse(
          200,
          lapsed
            ? deskOption({
                available: false,
                refusal: 'not_held',
                message: 'This place is no longer held. Start the registration again.',
                payBy: null,
                facility: null,
              })
            : deskOption(),
        ),
      'POST /baskets/{id}/reserve-for-desk': () => {
        lapsed = true;
        return fakeResponse(
          409,
          apiErrorBody('RESOURCE_CONFLICT', {
            details: { code: 'DESK_RESERVATION_REFUSED', refusal: 'not_held' },
          }),
        );
      },
    });
    const reserve = await screen.findByRole('button', { name: 'Reserve and pay at the desk' });
    await waitFor(() => expect(reserve).toBeEnabled());
    fireEvent.press(reserve);
    expect(
      within(await screen.findByTestId('desk-refused')).getByText(
        'This place is no longer held. Start the registration again.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('SPK-REG-006, SPK-UX-009: the reserved cart shows the code, the deadline and the desk, and has no way to pay that cannot work', async () => {
    const app = createRegistrationTestApp({
      routes: routes({ 'GET /baskets/{id}': { status: 200, body: RESERVED } }),
    });
    render(<BasketScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Your place is reserved' })).toBeOnTheScreen();
    expect(screen.getByTestId('desk-code')).toHaveTextContent('K7M-4QP');
    expect(screen.getByLabelText('Your code is K 7 M, 4 Q P')).toBeOnTheScreen();
    expect(screen.getByText(`Pay by ${PAY_BY}`)).toBeOnTheScreen();
    expect(screen.getByText('Front desk, Las Vegas Sports Park')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: /Review and pay|Pay in the app/ })).toBeNull();
    await app.settle();
  });

  it('SPK-REG-006: giving the place up asks once more, then releases the cart at its revision', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /baskets/{id}': { status: 200, body: RESERVED },
        'POST /baskets/{id}/release': {
          status: 200,
          body: { ...RESERVED, status: 'released', holdExpiresAt: null, revision: 5 },
        },
      }),
    });
    render(<BasketScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Give up my place' }));
    expect(app.fake.requests.some((r) => r.route === '/baskets/{id}/release')).toBe(false);
    fireEvent.press(await screen.findByTestId('give-up-confirm'));
    await waitFor(() => {
      const sent = app.fake.requests.find((r) => r.route === '/baskets/{id}/release');
      expect(sent?.body).toMatchObject({ expectedRevision: 4 });
    });
    await app.settle();
  });

  it('SPK-REG-006: a reservation that ran out says so', async () => {
    const app = createRegistrationTestApp({
      routes: routes({
        'GET /baskets/{id}': {
          status: 200,
          body: heldCart({
            status: 'expired',
            holdExpiresAt: null,
            deskReservation: deskReservation({ status: 'expired' }),
          }),
        },
      }),
    });
    render(<BasketScreen basketId={IDS.basket} />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText('Not paid in time. Your place was released'),
    ).toBeOnTheScreen();
    expect(screen.queryByTestId('desk-reserved')).toBeNull();
    await app.settle();
  });

  it('SPK-UX-001: a reserved cart is found again in "In progress" with its code and deadline', async () => {
    const app = createRegistrationTestApp({
      routes: routes({ 'GET /me/baskets': page([RESERVED]) }),
    });
    render(<InProgressCard />, { wrapper: app.wrapper });
    const row = await screen.findByTestId(`resume-basket-${IDS.basket}`);
    expect(within(row).getByText('Pay at the front desk')).toBeOnTheScreen();
    expect(within(row).getByText(/Code K7M-4QP/)).toBeOnTheScreen();
    expect(within(row).getByText(`Reserved. Pay at the front desk by ${PAY_BY}`)).toBeOnTheScreen();
    await act(async () => {
      fireEvent.press(row);
    });
    expect(mockRouter.push).toHaveBeenCalledWith(`/registration/basket/${IDS.basket}`);
    await app.settle();
  });
});
