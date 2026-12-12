/**
 * The Pay sheet in a release build with saved cards turned on (DEC-019; SPK-PAY-017 **Proposed**,
 * PA-16): the payment provider is not selected, so paying in the app is still not offered. The
 * sheet says to pay at the front desk and has no Pay button, no card row and no card entry, and
 * it does not read the saved cards.
 */
import { render, screen, within } from '@testing-library/react-native';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { PaySheet } from '../PaySheet';
import { PAY_AT_DESK_MESSAGE } from '../surfaces';
import { obligation, savedMethod } from '../testing/fixtures';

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

describe('Pay sheet (release build, saved cards on)', () => {
  it('DEC-019: still says to pay at the front desk, with no Pay button, no card row and no card entry', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ enabled: ['saved_payment_methods'] }),
        'GET /me/payment-methods': { status: 200, body: { items: [savedMethod()] } },
      },
    });
    render(
      <PaySheet
        open
        onClose={jest.fn()}
        obligation={obligation({ description: 'Spring Rec League' }) as never}
        subtitle="Maya · due Fri, Nov 27"
        onPaid={jest.fn()}
      />,
      { wrapper: app.wrapper },
    );
    const sheet = await screen.findByTestId('pay-sheet');
    expect(within(sheet).getByLabelText(PAY_AT_DESK_MESSAGE)).toBeOnTheScreen();
    expect(within(sheet).getByText('Or pay at the front desk.')).toBeOnTheScreen();
    expect(within(sheet).queryByRole('button', { name: /^Pay / })).toBeNull();
    expect(within(sheet).queryByText(/ending 4242/u)).toBeNull();
    expect(within(sheet).queryByRole('button', { name: 'Add a card' })).toBeNull();
    expect(within(sheet).queryByTestId('pay-card-entry')).toBeNull();
    expect(app.fake.requests.some((r) => r.route === '/me/payment-methods')).toBe(false);
    expect(app.fake.requests.some((r) => r.route === '/me/permissions')).toBe(false);
  });
});
