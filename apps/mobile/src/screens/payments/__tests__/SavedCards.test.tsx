/**
 * Saved cards (SPK-PAY-017 **Proposed**, PA-16, DEC-116; capability `saved_payment_methods`):
 * the account's own cards as display facts, make default, remove (confirmed, with the revision),
 * and a card a payment plan charges cannot be removed.
 */
import { apiErrorBody, fakeResponse } from '@sportspark/api-client/testing';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { savedMethod } from '../../../features/money/testing/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { IN_USE_TEXT, SavedCardsScreen } from '../SavedCardsScreen';

const VISA = '0192f1a0-0000-7000-8000-00000000c4a1';
const MASTERCARD = '0192f1a0-0000-7000-8000-00000000c4a2';
const visa = savedMethod({ id: VISA });
const mastercard = savedMethod({
  id: MASTERCARD,
  brand: 'mastercard',
  last4: '8810',
  expMonth: 2,
  expYear: 2027,
  isDefault: false,
  revision: 3,
});

const ON = { 'GET /me/permissions': mePermissions({ enabled: ['saved_payment_methods'] }) };

describe('Saved cards', () => {
  it('SPK-PAY-017: lists my cards by brand, last four and expiry, the default marked, with no card number anywhere', async () => {
    const app = createTestApp({
      routes: {
        ...ON,
        'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
      },
    });
    render(<SavedCardsScreen />, { wrapper: app.wrapper });
    const first = await screen.findByTestId(`saved-card-${VISA}`);
    expect(within(first).getByText('Visa ending 4242')).toBeOnTheScreen();
    expect(within(first).getByText('Expires 08/28')).toBeOnTheScreen();
    expect(within(first).getByLabelText('Default')).toBeOnTheScreen();
    const second = screen.getByTestId(`saved-card-${MASTERCARD}`);
    expect(within(second).getByText('Mastercard ending 8810')).toBeOnTheScreen();
    expect(screen.queryByText(/\d{12,19}/u)).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('makes another card the default with an Idempotency-Key', async () => {
    const app = createTestApp({
      routes: {
        ...ON,
        'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
        'POST /me/payment-methods/{id}/make-default': {
          status: 201,
          body: { ...mastercard, isDefault: true },
        },
      },
    });
    render(<SavedCardsScreen />, { wrapper: app.wrapper });
    fireEvent.press(
      await screen.findByRole('button', { name: 'Make Mastercard ending 8810 the default' }),
    );
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/me/payment-methods/{id}/make-default'),
      ).toBeDefined(),
    );
    const post = app.fake.requests.find((r) => r.route === '/me/payment-methods/{id}/make-default');
    expect(post?.params.id).toBe(MASTERCARD);
    expect(post?.headers['idempotency-key']).toMatch(/^key-/);
  });

  it('removes a card only after confirming, sending the revision it read', async () => {
    let items = [visa, mastercard];
    const app = createTestApp({
      routes: {
        ...ON,
        'GET /me/payment-methods': () => fakeResponse(200, { items }),
        'POST /me/payment-methods/{id}/remove': () => {
          items = [visa];
          return fakeResponse(201, { ...mastercard, status: 'removed' });
        },
      },
    });
    render(<SavedCardsScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Remove Mastercard ending 8810' }));
    // Nothing is sent until the confirmation.
    expect(app.fake.requests.some((r) => r.route === '/me/payment-methods/{id}/remove')).toBe(
      false,
    );
    const sheet = await screen.findByTestId('saved-card-remove');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Remove card' }));
    expect(await screen.findByText('Mastercard ending 8810 was removed.')).toBeOnTheScreen();
    const post = app.fake.requests.find((r) => r.route === '/me/payment-methods/{id}/remove');
    expect(post?.params.id).toBe(MASTERCARD);
    expect(post?.body).toEqual({ expectedRevision: 3 });
    await waitFor(() => expect(screen.queryByTestId(`saved-card-${MASTERCARD}`)).toBeNull());
  });

  it('a card a payment plan charges cannot be removed, and the row says why', async () => {
    const app = createTestApp({
      routes: {
        ...ON,
        'GET /me/payment-methods': {
          status: 200,
          body: { items: [savedMethod({ id: VISA, inUseByPlan: true })] },
        },
      },
    });
    render(<SavedCardsScreen />, { wrapper: app.wrapper });
    expect(await screen.findByText(IN_USE_TEXT)).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Remove Visa ending 4242' })).toBeDisabled();
  });

  it('a refused removal is shown as not done, and the card stays', async () => {
    const app = createTestApp({
      routes: {
        ...ON,
        'GET /me/payment-methods': { status: 200, body: { items: [visa, mastercard] } },
        'POST /me/payment-methods/{id}/remove': () =>
          fakeResponse(
            409,
            apiErrorBody('CONFLICT', { details: { code: 'PAYMENT_METHOD_IN_USE' } }),
          ),
      },
    });
    render(<SavedCardsScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Remove Mastercard ending 8810' }));
    const sheet = await screen.findByTestId('saved-card-remove');
    fireEvent.press(within(sheet).getByRole('button', { name: 'Remove card' }));
    await waitFor(() =>
      expect(
        app.fake.requests.find((r) => r.route === '/me/payment-methods/{id}/remove'),
      ).toBeDefined(),
    );
    expect(await screen.findByTestId(`saved-card-${MASTERCARD}`)).toBeOnTheScreen();
    expect(screen.queryByText('Mastercard ending 8810 was removed.')).toBeNull();
  });

  it('capability off: saved cards stay listed and removable, and adding is not offered', async () => {
    const app = createTestApp({
      routes: { 'GET /me/payment-methods': { status: 200, body: { items: [visa] } } },
    });
    render(<SavedCardsScreen />, { wrapper: app.wrapper });
    expect(await screen.findByText('Visa ending 4242')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Remove Visa ending 4242' })).toBeEnabled();
    expect(screen.queryByTestId('saved-cards-entry')).toBeNull();
  });
});
