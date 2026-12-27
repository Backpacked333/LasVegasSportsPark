/**
 * The way back from the provider's page in a browser (SPK-PAY-007, SPK-PAY-017 **Proposed**,
 * SPK-UX-008, §4.11; ADR-010): the address proves nothing, the API is asked, and the person ends
 * where the answer is shown.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Platform } from 'react-native';
import {
  CardStep,
  NOT_FINISHED_TEXT,
  PAGE_TEXT_IN_BROWSER,
} from '../../../features/money/cards/CardStep';
import { takeCardPlace } from '../../../features/money/cards/hosted-page';
import {
  IDS,
  accountRoutes,
  createRouterMock,
  paymentAttempt,
  savedMethod,
} from '../../../features/money/testing/fixtures';
import {
  TEST_NOW,
  createTestApp,
  paymentConfiguration,
  TEST_PAGE_ORIGIN,
} from '../../../testing/test-app';
import { CHECKING_CARD, CHECKING_PAYMENT, PaymentReturnScreen } from '../PaymentReturnScreen';

const mockRouter = createRouterMock();
let mockParams: Record<string, string> = {};
jest.mock('expo-router', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    ...jest.requireActual('expo-router'),
    useRouter: () => mockRouter,
    useLocalSearchParams: () => mockParams,
    Redirect: ({ href }: { href: string }) => <Text>{`to ${href}`}</Text>,
  };
});
jest.mock('../../../features/money/cards/hosted-page');
const place = jest.mocked(takeCardPlace);

const CHECK = 'POST /payments/{id}/check';
const CHECK_CARD = 'POST /me/payment-methods/{id}/check';
const CARD = '0192f1a0-0000-7000-8000-00000000c4a1';
const detail = (over: Record<string, unknown>) => ({
  ...paymentAttempt(over),
  refundableMinor: 0,
  refunds: [],
});

function open(
  params: Record<string, string>,
  routes: Record<string, FakeHandler | { status: number; body: unknown }>,
  session?: null,
) {
  mockParams = params;
  const app = createTestApp({
    toasts: true,
    ...(session === null ? { session } : {}),
    routes: { ...accountRoutes(), ...routes } as never,
  });
  render(<PaymentReturnScreen />, { wrapper: app.wrapper });
  return () => app.fake.requests.filter((r) => r.method === 'POST');
}

beforeEach(() => {
  mockRouter.replace.mockClear();
  place.mockReset().mockReturnValue(null);
});

describe('back from the card page (SPK-PAY-007, §4.11)', () => {
  it.each([
    [
      'its registration',
      { purpose: 'checkout', checkoutId: IDS.child },
      `/registration/outcome/${IDS.child}`,
    ],
    ['the team share', { contributionRequestId: IDS.child }, `/team/contribution/${IDS.child}`],
    ['the payment', {}, null],
  ])('asks what became of the payment and goes on to %s', async (_what, over, to) => {
    const payment = detail({ checkoutId: null, contributionRequestId: null, ...over });
    const sent = open(
      { payment: payment.id, status: 'paid' },
      { [CHECK]: { status: 201, body: payment } },
    );
    expect(await screen.findByText(`${CHECKING_PAYMENT}…`)).toBeTruthy();
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(to ?? `/payments/attempt/${payment.id}`),
    );
    expect(sent().map((r) => r.route)).toEqual([CHECK.replace('POST ', '')]);
    expect(screen.queryByText(/paid|received/iu)).toBeNull();
  });

  it('SPK-UX-008: without an answer it says so, claims nothing, and asks again on request', async () => {
    let answers = 0;
    const payment = detail({ checkoutId: null });
    open(
      { payment: payment.id },
      {
        [CHECK]: () => {
          answers += 1;
          return answers === 1
            ? fakeResponse(503, apiErrorBody('SERVICE_UNAVAILABLE'))
            : fakeResponse(201, payment);
        },
      },
    );
    expect(await screen.findByTestId('payment-return-failed')).toBeTruthy();
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Open your payments' })).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: /again/iu }));
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith(`/payments/attempt/${payment.id}`),
    );
  });

  it.each([
    ['active', '/registration/start/1', 'Visa ending 4242 was saved.'],
    ['pending', null, /isn't saved yet/u],
    ['failed', null, /wasn't saved/u],
  ])(
    'SPK-PAY-017: a card that is %s goes back to where it was asked for',
    async (status, from, says) => {
      place.mockReturnValue(from);
      const sent = open(
        { card: CARD },
        { [CHECK_CARD]: { status: 201, body: savedMethod({ id: CARD, status: status as never }) } },
      );
      expect(await screen.findByText(`${CHECKING_CARD}…`)).toBeTruthy();
      await waitFor(() =>
        expect(mockRouter.replace).toHaveBeenCalledWith(from ?? '/payments/methods'),
      );
      expect(place).toHaveBeenCalledWith(CARD);
      expect(await screen.findByText(says)).toBeTruthy();
      expect(sent()).toHaveLength(1);
    },
  );

  it('§4.13: an address that names nothing opens the payments and asks nothing', async () => {
    const sent = open({ payment: 'https://evil.example' }, {});
    expect(await screen.findByText('to /payments')).toBeTruthy();
    expect(sent()).toEqual([]);
  });

  it('a session that ended is signed in to first', async () => {
    const sent = open({ payment: IDS.child }, {}, null);
    expect(await screen.findByText('Sign in to see your payment.')).toBeTruthy();
    expect(sent()).toEqual([]);
  });
});

describe('a payment left waiting when the browser was closed (spec 3.7)', () => {
  const waiting = (minutesOld: number) =>
    paymentAttempt({
      status: 'action_required',
      waitingFor: 'card_page',
      createdAt: new Date(+TEST_NOW - minutesOld * 60_000).toISOString(),
      actionRequired: { type: 'hosted_page', url: `${TEST_PAGE_ORIGIN}/p/1` },
    }) as never;
  const show = async (minutesOld: number) => {
    const app = createTestApp({
      routes: {
        'GET /payment-configuration': paymentConfiguration('page'),
        [CHECK]: { status: 201, body: detail({ status: 'action_required' }) },
      } as never,
    });
    render(<CardStep payment={waiting(minutesOld)} onChanged={() => undefined} />, {
      wrapper: app.wrapper,
    });
    await screen.findByTestId('card-step');
    await act(async () => undefined);
    return () => app.fake.requests.filter((r) => r.method === 'POST').length;
  };

  it('is asked about once by itself in a browser, and only when it was left there', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'web');
    try {
      const sent = await show(5);
      expect(await screen.findByText(NOT_FINISHED_TEXT)).toBeTruthy();
      expect(screen.getByText(PAGE_TEXT_IN_BROWSER)).toBeTruthy();
      expect(sent()).toBe(1);
      screen.unmount();
      expect((await show(0))()).toBe(0);
    } finally {
      os.restore();
    }
    screen.unmount();
    expect((await show(5))()).toBe(0);
  });
});
