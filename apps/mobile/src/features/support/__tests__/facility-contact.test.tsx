/**
 * How to reach the front desk (SPK-SUPPORT-001, §4.13): shown wherever a person can be stuck, before
 * they have an account too, from the build's own configuration, and nowhere when a build names none.
 */
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { Linking } from 'react-native';
import { AccountScreen } from '../../../screens/account/AccountScreen';
import { apiError } from '../../../screens/account/__tests__/fixtures';
import { ClaimForm } from '../../../screens/account/components/ClaimForm';
import { AccountRecoveryScreen } from '../../../screens/onboarding/AccountRecoveryScreen';
import { SignInScreen } from '../../../screens/sign-in/SignInScreen';
import { WelcomeFlow } from '../../../screens/sign-in/WelcomeFlow';
import { SupportScreen } from '../../../screens/support/SupportScreen';
import { createTestApp, type TestAppOptions } from '../../../testing/test-app';

// A build a family installs: the development and demo sign-ins are not in it.
jest.mock('../../../dev', () => ({ DevSignIn: null }));
jest.mock('../../../demo', () => ({ DemoSignIn: null, DemoWelcome: null, DemoOverlay: null }));

const CONTACT = {
  phone: '+1 (555) 010-0000',
  email: 'desk@example.test',
  hours: 'Daily 8 to 8',
};
const managedSignIn: TestAppOptions['managedSignIn'] = {
  signIn: async () => null,
  renew: async () => {
    throw new Error('not used');
  },
};
const codePort = {
  requestCode: async () => ({ resendAfterSeconds: 60 }),
  verifyCode: async () => ({ kind: 'wrong' as const }),
  hint: null,
};

let openURL: jest.SpyInstance;
beforeEach(() => {
  openURL = jest.spyOn(Linking, 'openURL').mockResolvedValue(true);
});
afterEach(() => openURL.mockRestore());

function signedOut(ui: ReactElement, options: TestAppOptions = {}) {
  const app = createTestApp({ session: null, config: { supportContact: CONTACT }, ...options });
  render(ui, { wrapper: app.wrapper });
  return app;
}

function pressBoth() {
  fireEvent.press(screen.getByRole('button', { name: 'Call the front desk' }));
  expect(openURL).toHaveBeenLastCalledWith('tel:+15550100000');
  fireEvent.press(screen.getByRole('button', { name: 'Email the front desk' }));
  expect(openURL).toHaveBeenLastCalledWith('mailto:desk@example.test');
}

describe('SPK-SUPPORT-001: the front desk can be reached without signing in', () => {
  it.each([
    ['Support', <SupportScreen key="s" />],
    ['the You tab', <AccountScreen key="a" />],
    ['sign-in that is not available yet', <SignInScreen key="i" />],
    ['account recovery', <AccountRecoveryScreen key="r" />],
  ])('%s shows the phone, the email and the hours', async (_name, ui) => {
    signedOut(ui);
    expect(await screen.findByLabelText('Phone: +1 (555) 010-0000')).toBeOnTheScreen();
    expect(screen.getByLabelText('Email: desk@example.test')).toBeOnTheScreen();
    expect(screen.getByLabelText('Hours: Daily 8 to 8')).toBeOnTheScreen();
    pressBoth();
  });

  it.each([
    ['the managed sign-in', <SignInScreen key="m" />, { managedSignIn }],
    ['the code sign-in', <WelcomeFlow key="w" port={codePort} />, {}],
  ])('%s offers the call and the email under the way in', async (_name, ui, options) => {
    signedOut(ui, options);
    expect(
      await screen.findByText('Need a hand? The front desk can help. Daily 8 to 8'),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Call +1 (555) 010-0000' }));
    expect(openURL).toHaveBeenLastCalledWith('tel:+15550100000');
    fireEvent.press(screen.getByRole('button', { name: 'Email desk@example.test' }));
    expect(openURL).toHaveBeenLastCalledWith('mailto:desk@example.test');
  });

  it('a claim code that does not work shows who to call', async () => {
    const app = createTestApp({
      config: { supportContact: CONTACT },
      routes: { 'POST /claims/{token}/accept': () => apiError(404, 'NOT_FOUND') },
    });
    render(<ClaimForm initialToken="claim-token-0123456789" intro="Enter the claim code." />, {
      wrapper: app.wrapper,
    });
    expect(screen.queryByRole('button', { name: 'Call the front desk' })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Claim record' }));
    expect(await screen.findByLabelText('Claim code not recognised')).toBeOnTheScreen();
    pressBoth();
  });
});

describe('SPK-SUPPORT-001: a build that names no contact invents none', () => {
  it.each([
    ['Support', <SupportScreen key="s" />, 'support-contact-details'],
    ['the You tab', <AccountScreen key="a" />, 'facility-contact'],
    ['sign-in', <SignInScreen key="i" />, 'facility-contact'],
    ['account recovery', <AccountRecoveryScreen key="r" />, 'facility-contact'],
    ['the code sign-in', <WelcomeFlow key="w" port={codePort} />, 'welcome-desk'],
  ])('%s', async (_name, ui, testID) => {
    signedOut(ui, { config: {} });
    // The session is read first; the way in is drawn after it.
    await screen.findAllByRole('button');
    expect(screen.queryByTestId(testID)).toBeNull();
    expect(screen.queryByRole('button', { name: /^(Call|Email) /u })).toBeNull();
  });

  it('a contact with only a phone shows only the phone', async () => {
    signedOut(<SupportScreen />, {
      config: { supportContact: { phone: '555 0100', email: null, hours: null } },
    });
    expect(await screen.findByRole('button', { name: 'Call the front desk' })).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Email the front desk' })).toBeNull();
    expect(screen.queryByLabelText(/^Hours/u)).toBeNull();
  });
});
