import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManualConnectivity } from '../../connectivity/sources';
import { APP_CLIENT, APP_CODE, createSignInService } from '../../testing/sign-in-service';
import { createGotrueAccountService } from '../gotrue-account-service';
import { AccountPage } from '../AccountPage';

const EMAIL = 'pat@example.test';
const PASSWORD = 'four words make one';

const WEB = { clientId: 'web-client', returnTo: 'https://play.example.org/sign-in' };
const OWN = [{ clientId: APP_CLIENT, returnTo: 'sportspark://sign-in' }, WEB];

function open(options: { search?: string; askedBy?: string; returnTo?: string } = {}) {
  const service = createSignInService();
  const requestId = service.ask(options.askedBy, options.returnTo);
  const connectivity = createManualConnectivity();
  const leave = vi.fn();
  const user = userEvent.setup();
  render(
    <AccountPage
      parkName="Example Park"
      accounts={createGotrueAccountService(service.options)}
      ownApps={OWN}
      search={options.search ?? `?authorization_id=${requestId}`}
      connectivity={connectivity.source}
      leave={leave}
    />,
  );
  return { service, requestId, connectivity, leave, user };
}
type Page = ReturnType<typeof open>;

const field = (name: string) => screen.getByLabelText(name);
const press = (page: Page, name: string) => page.user.click(screen.getByRole('button', { name }));
async function signIn(page: Page, email = EMAIL, password = PASSWORD) {
  await page.user.type(field('Email address'), email);
  await page.user.type(field('Password'), password);
  await press(page, 'Sign in');
}

afterEach(() => vi.useRealTimers());

describe("the facility's own sign-in page (§4.13, §4.14, SPK-IAM-001, DEC-018)", () => {
  it('signs a person in and goes back to the app with its answer, keeping no session', async () => {
    const page = open();
    page.service.addUser(EMAIL, PASSWORD);
    expect(screen.getByRole('heading', { level: 1, name: 'Sign in' })).toBeInTheDocument();
    expect(screen.getAllByText(/Example Park/).length).toBeGreaterThan(0);
    await signIn(page);
    expect(await screen.findByRole('heading', { name: 'You are signed in' })).toHaveFocus();
    expect(page.leave).toHaveBeenCalledTimes(1);
    const address = page.leave.mock.calls[0]?.[0] as string;
    expect(address).toMatch(/^sportspark:\/\/sign-in\?code=/);
    // A browser that does not open the app by itself still has the way there.
    expect(screen.getByRole('link', { name: 'Back to the app' })).toHaveAttribute('href', address);
    expect(page.service.sessions).toHaveLength(0);
    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);
  });

  it('SPK-IAM-001: makes an account with a typed code, and the typed password is the one in force', async () => {
    const page = open();
    // Somebody else began an account with this address and a password of their own.
    await createGotrueAccountService(page.service.options).createAccount(EMAIL, 'a stranger knows');
    page.service.later(61_000);
    await press(page, 'Create an account');
    expect(screen.getByRole('heading', { name: 'Create your account' })).toHaveFocus();
    await page.user.type(field('Email address'), `  ${EMAIL} `);
    await page.user.type(field('Password'), 'short');
    await press(page, 'Create account');
    expect(field('Password')).toHaveAccessibleDescription(/Use at least 10 characters/);
    await page.user.clear(field('Password'));
    await page.user.type(field('Password'), PASSWORD);
    await press(page, 'Create account');

    expect(await screen.findByRole('heading', { name: 'Check your email' })).toHaveFocus();
    const code = field('Code');
    expect(code).toHaveAttribute('autocomplete', 'one-time-code');
    expect(code).toHaveAttribute('inputmode', 'numeric');
    await page.user.type(code, '000000');
    await press(page, 'Confirm and continue');
    expect(await screen.findByRole('alert')).toHaveTextContent('This code is not right');
    // Pasted as an email shows it, with a space.
    await page.user.clear(code);
    await page.user.click(code);
    const sent = page.service.code(EMAIL);
    await page.user.paste(` ${sent.slice(0, 3)} ${sent.slice(3)}`);
    await press(page, 'Confirm and continue');
    expect(await screen.findByRole('heading', { name: 'You are signed in' })).toBeInTheDocument();
    expect(page.service.users[0]).toMatchObject({ confirmed: true, password: PASSWORD });
    expect(page.service.sessions).toHaveLength(0);
  });

  it('does not hand over an account whose password could not be set: the person sets it first', async () => {
    const page = open();
    await press(page, 'Create an account');
    await page.user.type(field('Email address'), EMAIL);
    await page.user.type(field('Password'), PASSWORD);
    await press(page, 'Create account');
    await screen.findByRole('heading', { name: 'Check your email' });
    Object.assign(page.service.users[0] as object, { password: 'a stranger knows' });
    page.service.breakOn('/user');
    await page.user.type(field('Code'), page.service.code(EMAIL));
    await press(page, 'Confirm and continue');
    await screen.findByRole('heading', { name: 'Choose a new password' });
    expect(screen.getByRole('alert')).toHaveTextContent('could not be reached');
    expect(page.leave).not.toHaveBeenCalled();
    page.service.breakOn(null);
    await page.user.type(field('New password'), 'five words of my own');
    await press(page, 'Save and sign in');
    await screen.findByRole('heading', { name: 'You are signed in' });
    expect(page.service.users[0]?.password).toBe('five words of my own');
  });

  it('says the same about an address that has an account and one that has none', async () => {
    const words: string[] = [];
    for (const known of [true, false]) {
      const page = open();
      if (known) page.service.addUser(EMAIL, PASSWORD);
      await press(page, 'Create an account');
      await page.user.type(field('Email address'), EMAIL);
      await page.user.type(field('Password'), 'another four words');
      await press(page, 'Create account');
      await screen.findByRole('heading', { name: 'Check your email' });
      words.push(document.body.textContent ?? '');
      document.body.innerHTML = '';
    }
    expect(words[0]).toBe(words[1]);
    expect(words[0]).toContain('is new here, a code is on its way');
  });

  it('answers a wrong password, an unconfirmed address and too many tries in plain words', async () => {
    const page = open();
    page.service.addUser(EMAIL, PASSWORD).confirmed = false;
    await signIn(page, EMAIL, 'not this one');
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The email address or the password is not right.',
    );
    page.service.refuseWith(429, 'over_request_rate_limit');
    await press(page, 'Sign in');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('Too many tries. Wait a few minutes'),
    );
    page.service.refuseWith(null);
    await page.user.clear(field('Password'));
    await page.user.type(field('Password'), PASSWORD);
    await press(page, 'Sign in');
    await screen.findByRole('heading', { name: 'Check your email' });
    await page.user.type(field('Code'), page.service.code(EMAIL));
    await press(page, 'Confirm and continue');
    expect(await screen.findByRole('heading', { name: 'You are signed in' })).toBeInTheDocument();
  });

  it('a right password on an address that still waits for its code says so', async () => {
    const page = open();
    page.service.addUser(EMAIL, PASSWORD).confirmed = false;
    await signIn(page);
    await screen.findByRole('heading', { name: 'Check your email' });
    expect(screen.getByText(/Your address still has to be confirmed/)).toHaveTextContent(EMAIL);
    // It is their own address, and no other account waits: neither is offered.
    expect(screen.queryByText(/is new here/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use another address' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to sign-in' })).toBeInTheDocument();
  });

  it('SPK-UX-008: a mistyped address is corrected without typing the password again', async () => {
    const page = open();
    await press(page, 'Create an account');
    await page.user.type(field('Email address'), 'pat@exmaple.test');
    await page.user.type(field('Password'), PASSWORD);
    await press(page, 'Create account');
    await screen.findByRole('heading', { name: 'Check your email' });
    await press(page, 'Use another address');
    expect(screen.getByRole('heading', { name: 'Create your account' })).toHaveFocus();
    expect(field('Email address')).toHaveValue('pat@exmaple.test');
    expect(field('Password')).toHaveValue(PASSWORD);
    await page.user.clear(field('Email address'));
    await page.user.type(field('Email address'), EMAIL);
    await press(page, 'Create account');
    await screen.findByRole('heading', { name: 'Check your email' });
    await page.user.type(field('Code'), page.service.code(EMAIL));
    await press(page, 'Confirm and continue');
    expect(await screen.findByRole('heading', { name: 'You are signed in' })).toBeInTheDocument();
  });

  it('SPK-UX-008: a code whose answer was lost has worked, and the page says how to go on', async () => {
    const page = open();
    await press(page, 'Create an account');
    await page.user.type(field('Email address'), EMAIL);
    await page.user.type(field('Password'), PASSWORD);
    await press(page, 'Create account');
    await screen.findByRole('heading', { name: 'Check your email' });
    await page.user.type(field('Code'), page.service.code(EMAIL));
    page.service.loseAnswerOf('/verify');
    await press(page, 'Confirm and continue');
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be reached');
    await press(page, 'Confirm and continue');
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent(
        'This code may have worked a moment ago, when the connection broke: then your address is confirmed.',
      ),
    );
    await press(page, 'Set a new password');
    expect(field('Email address')).toHaveValue(EMAIL);
    page.service.later(61_000);
    await press(page, 'Send me a code');
    await screen.findByRole('heading', { name: 'Check your email' });
    await page.user.type(field('Code'), page.service.code(EMAIL));
    await press(page, 'Continue');
    await screen.findByRole('heading', { name: 'Choose a new password' });
    await page.user.type(field('New password'), PASSWORD);
    await press(page, 'Save and sign in');
    expect(await screen.findByRole('heading', { name: 'You are signed in' })).toBeInTheDocument();
  });

  it('sets a new password with a code from the email', async () => {
    const page = open();
    const person = page.service.addUser(EMAIL, PASSWORD);
    await page.user.type(field('Email address'), EMAIL);
    await press(page, 'Forgot your password?');
    expect(field('Email address')).toHaveValue(EMAIL);
    await press(page, 'Send me a code');
    await screen.findByRole('heading', { name: 'Check your email' });
    expect(screen.getByRole('button', { name: 'Send a new code' })).toBeDisabled();
    await page.user.type(field('Code'), page.service.code(EMAIL));
    await press(page, 'Continue');
    await screen.findByRole('heading', { name: 'Choose a new password' });
    // A password manager is told which account the new password is for.
    expect(document.querySelector('input[autocomplete="username"]')).toHaveValue(EMAIL);
    expect(field('New password')).toHaveAttribute('autocomplete', 'new-password');
    await page.user.type(field('New password'), 'five words of my own');
    await press(page, 'Save and sign in');
    await screen.findByRole('heading', { name: 'You are signed in' });
    expect(person.password).toBe('five words of my own');
  });

  it('§4.14: a person with an authenticator enters its code before the password changes', async () => {
    const page = open();
    const person = page.service.addUser(EMAIL, PASSWORD, { authenticator: true });
    await page.user.type(field('Email address'), EMAIL);
    await press(page, 'Forgot your password?');
    await press(page, 'Send me a code');
    await screen.findByRole('heading', { name: 'Check your email' });
    await page.user.type(field('Code'), page.service.code(EMAIL));
    await press(page, 'Continue');
    await screen.findByRole('heading', { name: 'Enter the code from your app' });
    await page.user.type(field('Code'), '111111');
    await press(page, 'Continue');
    expect(await screen.findByRole('alert')).toHaveTextContent('Codes change every 30 seconds');
    await page.user.clear(field('Code'));
    await page.user.type(field('Code'), APP_CODE);
    await press(page, 'Continue');
    await screen.findByRole('heading', { name: 'Choose a new password' });
    await page.user.type(field('New password'), 'five words of my own');
    await press(page, 'Save and sign in');
    await screen.findByRole('heading', { name: 'You are signed in' });
    expect(person.password).toBe('five words of my own');
  });

  it('ADR-010: signs a person in to the app in a browser, at its own address', async () => {
    const page = open({ askedBy: WEB.clientId, returnTo: WEB.returnTo });
    page.service.addUser(EMAIL, PASSWORD);
    await signIn(page);
    await screen.findByRole('heading', { name: 'You are signed in' });
    expect(page.leave.mock.calls[0]?.[0]).toMatch(/^https:\/\/play\.example\.org\/sign-in\?code=/);
  });

  it('refuses an app that is not ours: nothing is approved and nobody is sent anywhere', async () => {
    const page = open({ askedBy: 'someone-else' });
    page.service.addUser(EMAIL, PASSWORD);
    await signIn(page);
    expect(
      await screen.findByRole('heading', { name: 'This app is not ours' }),
    ).toBeInTheDocument();
    expect(page.leave).not.toHaveBeenCalled();
    expect(page.service.calls.some((c) => c.path.endsWith('/consent'))).toBe(false);
    expect(page.service.sessions).toHaveLength(0);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('never sends the answer to another address, whichever client it is registered with', async () => {
    for (const [clientId, returnTo] of [
      [APP_CLIENT, 'https://elsewhere.example.test/'],
      [APP_CLIENT, 'sportspark://sign-in.example'],
      [APP_CLIENT, WEB.returnTo],
      [WEB.clientId, 'sportspark://sign-in'],
      [WEB.clientId, 'https://play.example.org.elsewhere.test/sign-in'],
      [WEB.clientId, `${WEB.returnTo}/more`],
    ] as const) {
      const service = createSignInService();
      service.addUser(EMAIL, PASSWORD);
      const leave = vi.fn();
      const user = userEvent.setup();
      const { unmount } = render(
        <AccountPage
          parkName="Example Park"
          accounts={createGotrueAccountService(service.options)}
          ownApps={OWN}
          search={`?authorization_id=${service.ask(clientId, returnTo)}`}
          connectivity={createManualConnectivity().source}
          leave={leave}
        />,
      );
      await signIn({ user } as Page);
      await screen.findByRole('heading', { name: 'This app is not ours' });
      expect(leave).not.toHaveBeenCalled();
      unmount();
    }
  });

  it('says that the request has ended and that the account is fine', async () => {
    const page = open();
    page.service.addUser(EMAIL, PASSWORD);
    page.service.endRequest(page.requestId);
    await signIn(page);
    await screen.findByRole('heading', { name: 'Start again from the app' });
    expect(screen.getByText(/Your account is fine/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to the app' })).toHaveAttribute(
      'href',
      'sportspark://sign-in',
    );
    expect(screen.getByRole('link', { name: 'Back to the app in the browser' })).toHaveAttribute(
      'href',
      WEB.returnTo,
    );
    expect(page.service.sessions).toHaveLength(0);
  });

  it('without a connection it says so and submits nothing; a fault can be tried again', async () => {
    const page = open();
    page.service.addUser(EMAIL, PASSWORD);
    page.connectivity.set(false);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeDisabled());
    expect(screen.getByRole('alert')).toHaveTextContent('You are offline');
    page.connectivity.set(true);
    page.service.setDown(true);
    await signIn(page);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be reached');
    page.service.setDown(false);
    await press(page, 'Sign in');
    expect(await screen.findByRole('heading', { name: 'You are signed in' })).toBeInTheDocument();
  });

  it('opened without a request it says where to start', () => {
    const page = open({ search: '' });
    expect(screen.getByRole('heading', { name: 'Open this page from the app' })).toBeVisible();
    expect(page.service.calls).toHaveLength(0);
  });

  it('SPK-UX-009: a password can be shown, and the fields say what they are', async () => {
    const page = open();
    expect(field('Email address')).toHaveAttribute('name', 'username');
    expect(field('Email address')).toHaveAttribute('type', 'email');
    expect(field('Password')).toHaveAttribute('autocomplete', 'current-password');
    expect(field('Password')).toHaveAttribute('type', 'password');
    await page.user.click(screen.getByRole('checkbox', { name: 'Show password' }));
    expect(field('Password')).toHaveAttribute('type', 'text');
    await press(page, 'Sign in');
    expect(field('Email address')).toHaveAccessibleDescription(/Enter your email address/);
    expect(field('Email address')).toHaveAttribute('aria-invalid', 'true');
    expect(page.service.calls).toHaveLength(0);
  });

  it('SPK-UX-009: after asking for a new code the cursor is where it is typed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const page = open();
    page.service.addUser(EMAIL, PASSWORD);
    await press(page, 'Forgot your password?');
    await page.user.type(field('Email address'), EMAIL);
    await press(page, 'Send me a code');
    await screen.findByRole('heading', { name: 'Check your email' });
    const again = screen.getByRole('button', { name: 'Send a new code' });
    expect(again).toBeDisabled();
    page.service.later(61_000);
    act(() => void vi.advanceTimersByTime(61_000));
    expect(again).toBeEnabled();
    await page.user.click(again);
    expect(await screen.findByText(/Only the newest code works/)).toBeInTheDocument();
    expect(field('Code')).toHaveFocus();
    expect(again).toBeDisabled();
    expect(page.service.mails).toHaveLength(2);
  });

  it('SPK-UX-009: the cursor goes to the first field to correct, which says what is wrong', async () => {
    const page = open();
    await press(page, 'Sign in');
    expect(field('Email address')).toHaveFocus();
    await page.user.type(field('Email address'), 'pat@example');
    await press(page, 'Sign in');
    expect(field('Email address')).toHaveFocus();
    expect(field('Email address')).toHaveAccessibleDescription(/This address is not complete/);
    await page.user.type(field('Email address'), '.test');
    await press(page, 'Sign in');
    expect(field('Password')).toHaveFocus();
    expect(field('Password')).toHaveAccessibleDescription(/Enter your password/);

    await press(page, 'Forgot your password?');
    await press(page, 'Send me a code');
    await screen.findByRole('heading', { name: 'Check your email' });
    await press(page, 'Continue');
    expect(field('Code')).toHaveAccessibleDescription(/Enter the code from the email/);
    await page.user.type(field('Code'), '12345');
    await press(page, 'Continue');
    expect(field('Code')).toHaveFocus();
    expect(field('Code')).toHaveAccessibleDescription(/This is not the whole code/);
    expect(page.service.calls.some((c) => c.path === '/verify')).toBe(false);
  });
});
