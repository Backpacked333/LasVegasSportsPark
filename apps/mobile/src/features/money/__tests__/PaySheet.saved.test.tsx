/**
 * The Pay sheet with saved cards (handoff M 2b card row, M 3b decline, INTERACTIONS 2b row 3;
 * SPK-PAY-017 **Proposed**, PA-16, DEC-116; capability `saved_payment_methods`). Deterministic:
 * fake API, no timers.
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { PaySheet } from '../PaySheet';
import { obligation, paymentAttempt, receipt, savedMethod } from '../testing/fixtures';

jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));

const FEE = '0192f1a0-0000-7000-8000-00000000b0b1';
const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const MASTERCARD = '0192f1a0-0000-7000-8000-00000000c4a2';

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
const visa = savedMethod({ id: VISA });
const mastercard = savedMethod({
  id: MASTERCARD,
  brand: 'mastercard',
  last4: '8810',
  expMonth: 2,
  expYear: 2027,
  isDefault: false,
});

const paid: FakeHandler = () =>
  fakeResponse(201, {
    payment: paymentAttempt({ amountMinor: 12000, obligationId: FEE, paymentMethodId: VISA }),
    receipt: receipt({ amountMinor: 12000, allocatedMinor: 12000 }),
    obligation: { ...fee, status: 'paid' },
    overpaymentCreditId: null,
  });
const declinedAnswer: FakeHandler = () =>
  fakeResponse(201, {
    payment: paymentAttempt({
      status: 'failed',
      failureReason: 'card_declined',
      amountMinor: 12000,
      obligationId: FEE,
      paymentMethodId: VISA,
    }),
    receipt: null,
    obligation: fee,
    overpaymentCreditId: null,
  });

function renderSheet(
  routes: Record<string, FakeHandler | { status: number; body: unknown }>,
  enabled: string[] = ['saved_payment_methods'],
) {
  const onPaid = jest.fn();
  const app = createTestApp({
    routes: {
      'GET /me/permissions': mePermissions({ enabled: enabled as never }),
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

describe('Pay sheet with saved cards (SPK-PAY-017 Proposed, PA-16)', () => {
  it('M 2b: the card row names the default saved card, Change lists the others, and Pay names the card by its id', async () => {
    const { app, onPaid } = renderSheet({
      'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
      'POST /obligations/{id}/payments': paid,
    });
    const sheet = await screen.findByTestId('pay-sheet');
    expect(await within(sheet).findByText('Visa ending 4242')).toBeOnTheScreen();
    expect(within(sheet).getByText('Saved · expires 08/28')).toBeOnTheScreen();
    // No development scenario is offered while saved cards are what the account pays with.
    expect(within(sheet).queryByText(/Development payment method/u)).toBeNull();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Change payment method' }));
    expect(
      within(sheet).getByRole('radio', { name: 'Visa ending 4242', checked: true }),
    ).toBeOnTheScreen();
    expect(within(sheet).getByText('Expires 02/27')).toBeOnTheScreen();
    expect(within(sheet).getByRole('button', { name: 'Add a card' })).toBeOnTheScreen();
    fireEvent.press(within(sheet).getByRole('radio', { name: 'Mastercard ending 8810' }));
    expect(within(sheet).getByText('Mastercard ending 8810')).toBeOnTheScreen();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Change payment method' }));
    fireEvent.press(within(sheet).getByRole('radio', { name: 'Visa ending 4242' }));
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    await waitFor(() => expect(onPaid).toHaveBeenCalledTimes(1));
    const post = app.fake.requests.find((r) => r.route === '/obligations/{id}/payments');
    // A reference to the saved method: no token, and nothing that could be a card number.
    expect(post?.body).toEqual({ paymentMethodId: VISA });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
    expect(within(sheet).getByText('Or pay at the front desk.')).toBeOnTheScreen();
  });

  it('M 3b: a declined saved card turns red, says no money moved first, picks the next saved card and the button names it', async () => {
    const { app } = renderSheet({
      'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
      'POST /obligations/{id}/payments': declinedAnswer,
    });
    const sheet = await screen.findByTestId('pay-sheet');
    await within(sheet).findByText('Visa ending 4242');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    const declined = await within(sheet).findByTestId('pay-declined');
    // "You weren't charged." comes first, before the reason.
    expect(declined).toHaveTextContent(/^You weren't charged\.Your bank said no to this card\./u);
    expect(within(sheet).getByTestId('pay-method-declined')).toHaveTextContent(/Visa ending 4242/u);
    expect(within(sheet).getByLabelText('Declined by your bank')).toBeOnTheScreen();
    expect(within(sheet).getByText('Other saved cards')).toBeOnTheScreen();
    expect(
      within(sheet).getByRole('radio', { name: 'Mastercard ending 8810', checked: true }),
    ).toBeOnTheScreen();
    // The declined card is not offered again in this sheet.
    expect(within(sheet).queryByRole('radio', { name: 'Visa ending 4242' })).toBeNull();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00 with 8810' }));
    await waitFor(() =>
      expect(
        app.fake.requests.filter((r) => r.route === '/obligations/{id}/payments'),
      ).toHaveLength(2),
    );
    const posts = app.fake.requests.filter((r) => r.route === '/obligations/{id}/payments');
    expect(posts[1]?.body).toEqual({ paymentMethodId: MASTERCARD });
    // A new intent for the other card: a new key, so the declined attempt is never replayed.
    expect(posts[1]?.headers['idempotency-key']).not.toBe(posts[0]?.headers['idempotency-key']);
  });

  it('M 3b: with no other saved card after a decline, nothing is picked and Pay is disabled until a card is added', async () => {
    renderSheet({
      'GET /me/payment-methods': { status: 200, body: { items: [visa] } },
      'POST /obligations/{id}/payments': declinedAnswer,
    });
    const sheet = await screen.findByTestId('pay-sheet');
    await within(sheet).findByText('Visa ending 4242');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Pay $120.00' }));
    await within(sheet).findByTestId('pay-declined');
    expect(within(sheet).getByRole('button', { name: 'Pay $120.00' })).toBeDisabled();
    expect(within(sheet).getByRole('button', { name: 'Add a card' })).toBeOnTheScreen();
  });

  it('INTERACTIONS 2b row 3: with no saved card the row is "Add a card" and Pay is disabled until one is saved', async () => {
    let cards: unknown[] = [];
    const { app } = renderSheet({
      'GET /me/payment-methods': () => fakeResponse(200, { items: cards }),
      'POST /me/payment-methods': () => {
        cards = [visa];
        return fakeResponse(201, visa);
      },
    });
    const sheet = await screen.findByTestId('pay-sheet');
    const row = await within(sheet).findByRole('button', { name: 'Add a card' });
    expect(within(sheet).getByRole('button', { name: 'Pay $120.00' })).toBeDisabled();
    fireEvent.press(row);
    // The stand-in for the provider's hosted card fields: a set-up token, never card details.
    expect(within(sheet).queryByRole('textbox')).toBeNull();
    fireEvent.press(within(sheet).getByRole('button', { name: 'Save Visa ending 4242' }));
    expect(await within(sheet).findByText('Saved · expires 08/28')).toBeOnTheScreen();
    const post = app.fake.requests.find(
      (r) => r.method === 'POST' && r.route === '/me/payment-methods',
    );
    expect(post?.body).toEqual({ setupToken: 'seti_fake_visa', makeDefault: false });
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
    await waitFor(() =>
      expect(within(sheet).getByRole('button', { name: 'Pay $120.00' })).toBeEnabled(),
    );
  });

  it('a card whose set-up has no answer yet is not offered and the sheet says it is being confirmed', async () => {
    const unknown = savedMethod({
      id: MASTERCARD,
      status: 'unknown',
      brand: null,
      last4: null,
      expMonth: null,
      expYear: null,
      isDefault: false,
    });
    renderSheet({
      'GET /me/payment-methods': { status: 200, body: { items: [unknown] } },
      'POST /me/payment-methods': { status: 201, body: unknown },
    });
    const sheet = await screen.findByTestId('pay-sheet');
    fireEvent.press(await within(sheet).findByRole('button', { name: 'Add a card' }));
    fireEvent.press(
      within(sheet).getByRole('button', { name: 'Save A card whose set-up gets no answer' }),
    );
    expect(
      await within(sheet).findByText(
        "We're still confirming this card. It will appear here once it is saved.",
      ),
    ).toBeOnTheScreen();
    expect(within(sheet).queryByRole('radio')).toBeNull();
    expect(within(sheet).getByRole('button', { name: 'Pay $120.00' })).toBeDisabled();
  });

  it('capability off: the saved cards are never read and the development methods are offered as before', async () => {
    const { app } = renderSheet(
      { 'GET /me/payment-methods': { status: 200, body: { items: [visa] } } },
      [],
    );
    const sheet = await screen.findByTestId('pay-sheet');
    expect(await within(sheet).findByText('Succeeds at once')).toBeOnTheScreen();
    expect(within(sheet).queryByText('Visa ending 4242')).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/me/payment-methods')).toBe(false);
  });
});
