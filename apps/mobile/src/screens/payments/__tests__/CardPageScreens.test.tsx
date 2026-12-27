/**
 * The card page on the payment screens, as a build families install shows them (SPK-PAY-007,
 * SPK-PAY-017 **Proposed**, SPK-PAY-018 **Proposed**, §4.11, DEC-019): a balance paid on the
 * provider's page, a plan payment whose bank asks for the payer's confirmation, and a card saved
 * from Saved cards. Deterministic: fake API, a scripted browser.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { CardEntry } from '../../../features/money/cards/card-entry';
import {
  IDS,
  accountRoutes,
  createRouterMock,
  installment,
  installmentPlan,
  obligation,
  order,
  paymentAttempt,
  receipt,
  savedMethod,
} from '../../../features/money/testing/fixtures';
import {
  TEST_PAGE_ORIGIN,
  createTestApp,
  mePermissions,
  paymentConfiguration,
} from '../../../testing/test-app';
import { ManagePlanSheet } from '../ManagePlanSheet';
import { ObligationScreen } from '../ObligationScreen';
import { SavedCardsScreen } from '../SavedCardsScreen';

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

const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const PAGE = `${TEST_PAGE_ORIGIN}/p/session-1`;
const BANK = 'https://bank.example.test/confirm/1';
const PAID = obligation({
  status: 'settled',
  totals: {
    amountMinor: 4000,
    receivedMinor: 4000,
    allocatedMinor: 4000,
    remainingMinor: 0,
    excessMinor: 0,
    currency: 'USD',
  },
});

function start(
  ui: React.ReactElement,
  routes: Record<string, FakeHandler | { status: number; body: unknown }>,
  enabled: string[] = [],
) {
  const opened: string[] = [];
  const cardEntry: CardEntry = {
    open: (url) => {
      opened.push(url);
      return Promise.resolve('returned');
    },
  };
  const app = createTestApp({
    cardEntry,
    routes: {
      ...accountRoutes(),
      'GET /me/permissions': mePermissions({ enabled: enabled as never }),
      'GET /payment-configuration': paymentConfiguration('page'),
      ...routes,
    } as never,
  });
  render(ui, { wrapper: app.wrapper });
  const sent = (route: string) =>
    app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);
  return { opened, sent };
}

describe('paying with a card on the payment screens (SPK-PAY-007, §4.11)', () => {
  it('a balance: Pay opens the page, and "Payment received" comes from the API after it', async () => {
    let paid = false;
    const waiting = paymentAttempt({
      status: 'action_required',
      waitingFor: 'card_page',
      actionRequired: { type: 'hosted_page', url: PAGE },
      evidenceSource: null,
      resolvedAt: null,
    });
    const { opened, sent } = start(<ObligationScreen obligationId={IDS.obligation} />, {
      'GET /obligations/{id}': () => fakeResponse(200, paid ? PAID : obligation()),
      'GET /orders/{id}': { status: 200, body: order() },
      'GET /installment-plans/{id}': { status: 200, body: installmentPlan() },
      'POST /obligations/{id}/payments': () =>
        fakeResponse(201, {
          payment: waiting,
          receipt: null,
          obligation: obligation(),
          overpaymentCreditId: null,
        }),
      'POST /payments/{id}/check': () => {
        paid = true;
        return fakeResponse(201, {
          ...paymentAttempt({ status: 'succeeded' }),
          receipt: receipt(),
          refundableMinor: 4000,
          refunds: [],
        });
      },
    });
    const pay = await screen.findByRole('button', { name: 'Pay $40.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    await waitFor(() =>
      expect(screen.getByLabelText('Left to pay, $0.00, Paid')).toBeOnTheScreen(),
    );
    expect(opened).toEqual([PAGE]);
    expect(sent('/obligations/{id}/payments').map((r) => r.body)).toEqual([{ cardPage: true }]);
    expect(sent('/payments/{id}/check')).toHaveLength(1);
  });

  it('a plan: a bank that asks the payer to confirm gets its step, and nothing later is charged before it is answered', async () => {
    const SECOND = '0192f1a0-0000-7000-8000-00000000b0c2';
    const THIRD = '0192f1a0-0000-7000-8000-00000000b0c3';
    const asks = paymentAttempt({
      status: 'action_required',
      waitingFor: 'bank',
      actionRequired: { type: 'authenticate', url: BANK },
      obligationId: SECOND,
      paymentMethodId: VISA,
      evidenceSource: null,
      resolvedAt: null,
    });
    const { opened, sent } = start(
      <ManagePlanSheet open onClose={jest.fn()} />,
      {
        'GET /me/installment-plans': {
          status: 200,
          body: {
            items: [
              {
                plan: installmentPlan({
                  orderId: null,
                  paymentMethodId: VISA,
                  totalMinor: 12000,
                  outstandingMinor: 8000,
                  installments: [
                    installment(1, { status: 'paid', paidAt: '2026-10-24T19:00:00.000Z' }),
                    installment(2, { obligationId: SECOND, dueAt: '2026-11-23T20:00:00.000Z' }),
                    installment(3, { obligationId: THIRD, dueAt: '2026-12-23T20:00:00.000Z' }),
                  ],
                }),
                description: 'Spring Rec League',
              },
            ],
          },
        },
        'GET /me/payment-methods': {
          status: 200,
          body: { items: [savedMethod({ id: VISA, inUseByPlan: true })] },
        },
        'POST /obligations/{id}/payments': () =>
          fakeResponse(201, {
            payment: asks,
            receipt: null,
            obligation: obligation({ id: SECOND }),
            overpaymentCreditId: null,
          }),
        'POST /payments/{id}/check': () =>
          fakeResponse(201, {
            ...asks,
            status: 'succeeded',
            waitingFor: null,
            actionRequired: null,
            refundableMinor: 4000,
            refunds: [],
          }),
      },
      ['saved_payment_methods', 'pay_time_installments'],
    );
    const pay = await screen.findByRole('button', { name: 'Pay the rest now · $80.00' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.press(pay);
    const bank = await screen.findByRole('button', { name: 'Authenticate with your bank' });
    expect(opened).toEqual([]);
    expect(sent('/obligations/{id}/payments').map((r) => r.params.id)).toEqual([SECOND]);
    await waitFor(() => expect(bank).toBeEnabled());
    fireEvent.press(bank);
    expect(await screen.findByText('This payment went through.')).toBeOnTheScreen();
    expect(opened).toEqual([BANK]);
    expect(sent('/obligations/{id}/payments')).toHaveLength(1);
  });

  it('Saved cards: "Add a card" goes to the provider’s page, never to a field of this app', async () => {
    let saved = false;
    const { opened, sent } = start(
      <SavedCardsScreen />,
      {
        'GET /me/payment-methods': () =>
          fakeResponse(200, { items: saved ? [savedMethod({ id: VISA })] : [] }),
        'POST /me/payment-methods': () =>
          fakeResponse(
            201,
            savedMethod({
              id: VISA,
              status: 'pending',
              brand: null,
              last4: null,
              actionRequired: { type: 'hosted_page', url: PAGE },
            }),
          ),
        'POST /me/payment-methods/{id}/check': () => {
          saved = true;
          return fakeResponse(201, savedMethod({ id: VISA }));
        },
      },
      ['saved_payment_methods'],
    );
    const page = await screen.findByRole('button', { name: 'Continue to the card page' });
    await waitFor(() => expect(page).toBeEnabled());
    expect(screen.UNSAFE_queryAllByProps({ keyboardType: 'number-pad' })).toEqual([]);
    fireEvent.press(page);
    const list = await screen.findByTestId(`saved-card-${VISA}`);
    expect(within(list).getByText('Visa ending 4242')).toBeOnTheScreen();
    expect(opened).toEqual([PAGE]);
    expect(sent('/me/payment-methods/{id}/check')).toHaveLength(1);
  });
});
