/**
 * Paying with a card on the payment provider's own page, as a build families install does it
 * (SPK-PAY-007, §4.11, §4.13, §4.14, DEC-019): the server decides whether a card is taken; the page
 * opens in the browser; what became of the payment is always the API's answer, never the way back;
 * the card page is closed before the payment is made another way; a bank that asks for the payer's
 * confirmation; and a card saved on the page. Deterministic: fake API, a scripted browser.
 */
import {
  apiErrorBody,
  fakeResponse,
  type FakeHandler,
  type FakeRequest,
} from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import {
  TEST_PAGE_ORIGIN,
  createTestApp,
  mePermissions,
  paymentConfiguration,
} from '../../../testing/test-app';
import type { CardEntry } from '../cards/card-entry';
import { CardStep } from '../cards/CardStep';
import { PaySheet } from '../PaySheet';
import { CARDS_UNCHECKED_MESSAGE, PAY_AT_DESK_MESSAGE } from '../surfaces';
import { obligation, paymentAttempt, receipt, savedMethod } from '../testing/fixtures';

// Release bundles drop the development module (`__DEV__` is false); stand in for that here.
jest.mock('../dev', () => ({
  DevPaymentMethodPicker: null,
  DEV_PAYMENT_METHODS: null,
  DEV_PAYMENT_CAPTIONS: null,
  DEV_CARD_SETUPS: null,
}));
jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));

const FEE = '0192f1a0-0000-7000-8000-00000000b0b1';
const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const PAGE = `${TEST_PAGE_ORIGIN}/p/session-1`;
const BANK = 'https://bank.example.test/confirm/1';

const fee = obligation({
  id: FEE,
  description: 'Spring Rec League',
  orderId: null,
  source: { kind: 'manual', id: null },
  totals: {
    amountMinor: 12000,
    receivedMinor: 0,
    allocatedMinor: 0,
    remainingMinor: 12000,
    excessMinor: 0,
    currency: 'USD',
  },
});

const attempt = (overrides: Record<string, unknown> = {}) =>
  paymentAttempt({ amountMinor: 12000, obligationId: FEE, ...overrides });
const waitsForPage = (over: Record<string, unknown> = {}) =>
  attempt({
    status: 'action_required',
    waitingFor: 'card_page',
    actionRequired: { type: 'hosted_page', url: PAGE, expiresAt: '2026-10-24T12:30:00.000Z' },
    evidenceSource: null,
    resolvedAt: null,
    ...over,
  });
const waitsForBank = () =>
  attempt({
    status: 'action_required',
    waitingFor: 'bank',
    actionRequired: { type: 'authenticate', url: BANK },
    evidenceSource: null,
    resolvedAt: null,
  });
const detail = (payment: object) => ({ ...payment, refundableMinor: 0, refunds: [] });
const outcome = (payment: object) => ({
  payment,
  receipt: null,
  obligation: fee,
  overpaymentCreditId: null,
});
const EMPTY = { status: 200, body: { items: [] } };

/** The browser, scripted: what it was asked to open, and how it came back. */
function scriptedBrowser(back: 'returned' | 'closed' | 'fails' = 'returned') {
  const opened: string[] = [];
  const entry: CardEntry = {
    open: (url) => {
      opened.push(url);
      return back === 'fails' ? Promise.reject(new Error('no browser')) : Promise.resolve(back);
    },
  };
  return { opened, entry };
}

function renderSheet(
  routes: Record<string, FakeHandler | { status: number; body: unknown }>,
  options: { entry?: CardEntry; saved?: boolean } = {},
) {
  const onPaid = jest.fn();
  const app = createTestApp({
    ...(options.entry ? { cardEntry: options.entry } : {}),
    routes: {
      'GET /me/permissions': mePermissions({
        enabled: (options.saved ? ['saved_payment_methods'] : []) as never,
      }),
      'GET /payment-configuration': paymentConfiguration('page'),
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
  const sent = (route: string) =>
    app.fake.requests.filter((r: FakeRequest) => r.method === 'POST' && r.route === route);
  return { app, onPaid, sent };
}

describe('whether a card is taken is the server’s answer (SPK-PAY-007, §5.2, DEC-019)', () => {
  it('off: says to pay at the front desk, with no Pay button', async () => {
    renderSheet({ 'GET /payment-configuration': paymentConfiguration('none') });
    const sheet = await screen.findByTestId('pay-sheet');
    expect(await within(sheet).findByLabelText(PAY_AT_DESK_MESSAGE)).toBeOnTheScreen();
    expect(within(sheet).queryByRole('button', { name: /^Pay / })).toBeNull();
  });

  it('the stand-in provider of a development installation is never offered in a build families install', async () => {
    renderSheet({ 'GET /payment-configuration': paymentConfiguration('test') });
    const sheet = await screen.findByTestId('pay-sheet');
    expect(await within(sheet).findByLabelText(PAY_AT_DESK_MESSAGE)).toBeOnTheScreen();
    expect(within(sheet).queryByRole('button', { name: /^Pay / })).toBeNull();
  });

  it('unreachable: never claims cards are not taken; "Try again" asks again and then offers the card', async () => {
    let up = false;
    renderSheet({
      'GET /payment-configuration': () =>
        up
          ? fakeResponse(200, paymentConfiguration('page').body)
          : fakeResponse(503, apiErrorBody('INTEGRATION_UNAVAILABLE')),
    });
    const sheet = await screen.findByTestId('pay-sheet');
    expect(await within(sheet).findByLabelText(CARDS_UNCHECKED_MESSAGE)).toBeOnTheScreen();
    expect(within(sheet).queryByLabelText(PAY_AT_DESK_MESSAGE)).toBeNull();
    up = true;
    fireEvent.press(within(sheet).getByRole('button', { name: 'Try again' }));
    expect(await within(sheet).findByText('Credit or debit card')).toBeOnTheScreen();
    expect(within(sheet).getByRole('button', { name: 'Pay $120.00' })).toBeOnTheScreen();
  });
});

describe('the card page (SPK-PAY-007, §4.11)', () => {
  it('Pay opens the page at once; back in the app the API is asked, and only its answer says it was paid', async () => {
    const browser = scriptedBrowser();
    const { onPaid, sent } = renderSheet(
      {
        'POST /obligations/{id}/payments': () => fakeResponse(201, outcome(waitsForPage())),
        'POST /payments/{id}/check': () => fakeResponse(201, detail(attempt())),
      },
      { entry: browser.entry },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    expect(await within(sheet).findByText('You enter it on a secure payment page')).toBeTruthy();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    expect(browser.opened).toEqual([PAGE]);
    // No card number, and no token: the app only asks for the provider's page.
    expect(sent('/obligations/{id}/payments').map((r) => r.body)).toEqual([{ cardPage: true }]);
    expect(sent('/payments/{id}/check')).toHaveLength(1);
    expect(onPaid.mock.calls[0]?.[0]?.payment.status).toBe('succeeded');
  });

  it('closed before paying: nothing is said to be paid, nothing is said to have failed, and the page opens again', async () => {
    const browser = scriptedBrowser('closed');
    const { onPaid, sent } = renderSheet(
      {
        'POST /obligations/{id}/payments': () => fakeResponse(201, outcome(waitsForPage())),
        'POST /payments/{id}/check': () => fakeResponse(201, detail(waitsForPage())),
      },
      { entry: browser.entry },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Pay $120.00' }));
    expect(await within(sheet).findByText(/This payment isn't finished yet/)).toBeOnTheScreen();
    expect(within(sheet).queryByRole('button', { name: /^Pay \$/ })).toBeNull();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Open the payment page' }));
    await waitFor(() => expect(browser.opened).toEqual([PAGE, PAGE]));
    await waitFor(() => expect(sent('/payments/{id}/check')).toHaveLength(2));
    // One payment: the page of the same one was opened again.
    expect(sent('/obligations/{id}/payments')).toHaveLength(1);
    expect(onPaid).not.toHaveBeenCalled();
  });

  it('SPK-PAY-012: "Pay another way" closes the page at the provider first, then says nothing was charged and lets the person pay again', async () => {
    const browser = scriptedBrowser('closed');
    const { sent } = renderSheet(
      {
        'POST /obligations/{id}/payments': () => fakeResponse(201, outcome(waitsForPage())),
        'POST /payments/{id}/check': () => fakeResponse(201, detail(waitsForPage())),
        'POST /payments/{id}/close-page': () =>
          fakeResponse(201, detail(attempt({ status: 'canceled', actionRequired: null }))),
      },
      { entry: browser.entry },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Pay $120.00' }));
    await within(sheet).findByText(/This payment isn't finished yet/);
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay another way' }));
    expect(await within(sheet).findByTestId('pay-page-ended')).toHaveTextContent(
      /You weren't charged\.The payment page is closed\./,
    );
    expect(sent('/payments/{id}/close-page').map((r) => r.body)).toEqual([{}]);
    const again = within(sheet).getByRole('button', { name: 'Pay $120.00' });
    expect(again).toBeEnabled();
    fireEvent.press(again);
    await waitFor(() => expect(sent('/obligations/{id}/payments')).toHaveLength(2));
    const [first, second] = sent('/obligations/{id}/payments');
    expect(second?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
  });

  it('a page that could not be closed keeps the payment open and claims nothing', async () => {
    const browser = scriptedBrowser('closed');
    const { onPaid } = renderSheet(
      {
        'POST /obligations/{id}/payments': () => fakeResponse(201, outcome(waitsForPage())),
        'POST /payments/{id}/check': () => fakeResponse(201, detail(waitsForPage())),
        'POST /payments/{id}/close-page': () =>
          fakeResponse(
            409,
            apiErrorBody('RESOURCE_CONFLICT', {
              message: 'A card payment for this is still open and could not be stopped just now.',
            }),
          ),
      },
      { entry: browser.entry },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Pay $120.00' }));
    await within(sheet).findByText(/This payment isn't finished yet/);
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay another way' }));
    expect(await within(sheet).findByText(/could not be stopped just now/)).toBeOnTheScreen();
    expect(within(sheet).queryByText("You weren't charged.")).toBeNull();
    expect(within(sheet).queryByRole('button', { name: /^Pay \$/ })).toBeNull();
    expect(onPaid).not.toHaveBeenCalled();
  });

  it('§4.14: a page at any other address than the provider’s is never opened', async () => {
    const browser = scriptedBrowser();
    const elsewhere = `${TEST_PAGE_ORIGIN}.evil.example/p/1`;
    const { sent } = renderSheet(
      {
        'POST /obligations/{id}/payments': () =>
          fakeResponse(
            201,
            outcome(waitsForPage({ actionRequired: { type: 'hosted_page', url: elsewhere } })),
          ),
      },
      { entry: browser.entry },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Pay $120.00' }));
    expect(await within(sheet).findByText(/The page couldn't be opened/)).toBeOnTheScreen();
    expect(browser.opened).toEqual([]);
    expect(sent('/payments/{id}/check')).toHaveLength(0);
    // The address is a key to the payment: it is never shown, not even a refused one.
    expect(screen.queryByText(/evil\.example/)).toBeNull();
  });

  it('a phone that cannot open a browser says so, and nothing was paid', async () => {
    const browser = scriptedBrowser('fails');
    const { onPaid } = renderSheet(
      { 'POST /obligations/{id}/payments': () => fakeResponse(201, outcome(waitsForPage())) },
      { entry: browser.entry },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Pay $120.00' }));
    expect(
      await within(sheet).findByText(/The page couldn't be opened\. Nothing was paid\./),
    ).toBeOnTheScreen();
    expect(within(sheet).getByRole('button', { name: 'Open the payment page' })).toBeEnabled();
    expect(onPaid).not.toHaveBeenCalled();
  });
});

describe('the bank asks the payer to confirm (SPK-PAY-007, §4.11)', () => {
  it('"Authenticate with your bank" opens the bank’s page only when pressed, and "Check now" settles it', async () => {
    const browser = scriptedBrowser();
    let settled = false;
    const { onPaid, sent } = renderSheet(
      {
        'GET /me/payment-methods': {
          status: 200,
          body: { items: [savedMethod({ id: VISA })] },
        },
        'POST /obligations/{id}/payments': () => fakeResponse(201, outcome(waitsForBank())),
        'POST /payments/{id}/check': () =>
          fakeResponse(201, detail(settled ? attempt() : waitsForBank())),
      },
      { entry: browser.entry, saved: true },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    await within(sheet).findByText('Visa ending 4242');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    const authenticate = await within(sheet).findByRole('button', {
      name: 'Authenticate with your bank',
    });
    expect(browser.opened).toEqual([]);
    // There is no card page to close here.
    expect(within(sheet).queryByRole('button', { name: 'Pay another way' })).toBeNull();
    fireEvent.press(authenticate);
    await within(sheet).findByText(/This payment isn't finished yet/);
    expect(browser.opened).toEqual([BANK]);
    expect(onPaid).not.toHaveBeenCalled();
    settled = true;
    fireEvent.press(within(sheet).getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    expect(sent('/payments/{id}/check')).toHaveLength(2);
    expect(sent('/obligations/{id}/payments').map((r) => r.body)).toEqual([
      { paymentMethodId: VISA },
    ]);
  });
});

describe('another guardian who sees the payment (SPK-PAY-007, §4.10)', () => {
  it('reads what it waits for and gets no button, because only the payer receives the step', async () => {
    const app = createTestApp({
      routes: { 'GET /payment-configuration': paymentConfiguration('page') },
    });
    render(
      <CardStep payment={waitsForPage({ actionRequired: null }) as never} onChanged={jest.fn()} />,
      { wrapper: app.wrapper },
    );
    expect(
      await screen.findByText(/Waiting for the person who is paying to enter their card/),
    ).toBeOnTheScreen();
    expect(screen.queryAllByRole('button')).toEqual([]);
  });
});

describe('saving a card on the provider’s page (SPK-PAY-017 Proposed, PA-16)', () => {
  const SETUP = `${TEST_PAGE_ORIGIN}/s/setup-1`;

  it('opens the page, asks the API, and pays with the card once it is saved', async () => {
    const browser = scriptedBrowser();
    let saved = false;
    const { onPaid, sent } = renderSheet(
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
              actionRequired: { type: 'hosted_page', url: SETUP },
            }),
          ),
        'POST /me/payment-methods/{id}/check': () => {
          saved = true;
          return fakeResponse(201, savedMethod({ id: VISA }));
        },
        'POST /obligations/{id}/payments': () =>
          fakeResponse(201, { ...outcome(attempt()), receipt: receipt({ amountMinor: 12000 }) }),
      },
      { entry: browser.entry, saved: true },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    // No card is saved yet: the page for this one payment is what is offered.
    await within(sheet).findByText('Credit or debit card');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Change payment method' }));
    fireEvent.press(within(sheet).getByRole('button', { name: 'Add a card' }));
    fireEvent.press(
      await within(sheet).findByRole('button', { name: 'Continue to the card page' }),
    );
    expect(await within(sheet).findByText('Visa ending 4242')).toBeOnTheScreen();
    expect(browser.opened).toEqual([SETUP]);
    expect(sent('/me/payment-methods').map((r) => r.body)).toEqual([
      { cardPage: true, makeDefault: false },
    ]);
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    expect(sent('/obligations/{id}/payments').map((r) => r.body)).toEqual([
      { paymentMethodId: VISA },
    ]);
  });

  it('a page closed early says the card is not saved yet, with "Check again"', async () => {
    const browser = scriptedBrowser('closed');
    const pending = savedMethod({
      id: VISA,
      status: 'pending',
      brand: null,
      last4: null,
      actionRequired: { type: 'hosted_page', url: SETUP },
    });
    const { sent } = renderSheet(
      {
        'GET /me/payment-methods': EMPTY,
        'POST /me/payment-methods': () => fakeResponse(201, pending),
        'POST /me/payment-methods/{id}/check': () => fakeResponse(201, pending),
      },
      { entry: browser.entry, saved: true },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    await within(sheet).findByText('Credit or debit card');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Change payment method' }));
    fireEvent.press(within(sheet).getByRole('button', { name: 'Add a card' }));
    fireEvent.press(
      await within(sheet).findByRole('button', { name: 'Continue to the card page' }),
    );
    expect(await within(sheet).findByText(/The card isn't saved yet/)).toBeOnTheScreen();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(sent('/me/payment-methods/{id}/check')).toHaveLength(2));
  });
});
