/**
 * SCR-C-01, SCR-C-02 in a browser (SPK-UX-001 as PA-23 proposes, §4.12, §4.13, §4.14; ADR-010).
 */
import { OidcError, type Schema } from '@sportspark/api-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';
import { UNDECIDED_RETRY_MS } from '../../../providers/AppProviders';
import { BrowserSession, type TabMessage } from '../../../session/browser/browser-session';
import type { BrowserSignIn } from '../../../session/browser/browser-sign-in';
import type { WebSessionApi } from '../../../session/browser/web-session-api';
import { RequireSession } from '../../../session/RequireSession';
import { createTestApp, TEST_NOW } from '../../../testing/test-app';
import { apiError, me, ok } from '../../account/__tests__/fixtures';
import { COOKIES_REFUSED } from '../BrowserSignInView';
import { SignInScreen } from '../SignInScreen';

const mockRouter = {
  replace: jest.fn(),
  push: jest.fn(),
  back: jest.fn(),
  canGoBack: jest.fn(),
  setParams: jest.fn(),
};
jest.mock('expo-router', () => ({
  ...jest.requireActual<object>('expo-router'),
  useRouter: () => mockRouter,
  useNavigation: () => ({ setOptions: jest.fn() }),
}));
jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));

const CLASS = '/registration/offering/swim';
const TOKEN: Schema<'WebSession'> = {
  accessToken: 'access-token',
  expiresAt: '2026-10-24T13:00:00.000Z',
};
const { accountId } = me({}).principal;

function openBrowser(options: { returned?: boolean; signedIn?: boolean; cookies?: boolean } = {}) {
  let note: 'in' | 'leaving' | 'none' = options.signedIn ? 'in' : 'none';
  let tell: (message: TabMessage) => void = () => undefined;
  const api: jest.Mocked<WebSessionApi> = {
    start: jest.fn(async (_body) => TOKEN),
    renew: jest.fn(async () => TOKEN),
    end: jest.fn(async () => undefined),
    accountOf: jest.fn(async (_token): Promise<string | null> => accountId),
  };
  const session = new BrowserSession(api, {
    now: () => TEST_NOW,
    tabs: { tell: () => undefined, listen: (heard) => (tell = heard) },
    note: { read: () => note, write: (next) => void (note = next) },
    alone: (task) => task(),
    forget: () => undefined,
    startAfresh: () => undefined,
  });
  const signIn: jest.Mocked<BrowserSignIn> = {
    isReturn: jest.fn(() => options.returned === true),
    begin: jest.fn(async (_options) => undefined),
    finish: jest.fn(async () => ({
      session: await session.start({
        code: 'c',
        codeVerifier: 'v',
        nonce: 'n',
        keepSignedIn: false,
      }),
      returnTo: CLASS,
    })),
    keepsCookies: jest.fn(() => options.cookies !== false),
    onShownAgain: jest.fn((_shown) => () => undefined),
  };
  return { api, signIn, session, otherTab: (message: TabMessage) => act(() => tell(message)) };
}

beforeEach(() => jest.clearAllMocks());

describe('signing in from a browser (ADR-010)', () => {
  it('leaves for the sign-in page; "Keep me signed in" starts unticked (DEC-134)', async () => {
    const browser = openBrowser();
    const app = createTestApp({ browser });
    render(<SignInScreen />, { wrapper: app.wrapper });
    const keep = await screen.findByRole('checkbox', { name: 'Keep me signed in on this device' });
    expect(keep).not.toBeChecked();
    fireEvent.press(keep);
    expect(keep).toBeChecked();
    fireEvent.press(screen.getByRole('button', { name: 'Continue to sign-in' }));
    await waitFor(() => expect(browser.signIn.begin).toHaveBeenCalledTimes(1));
    expect(browser.signIn.begin.mock.calls[0]?.[0].keepSignedIn).toBe(true);
    expect(screen.getByRole('button', { name: 'Continue to sign-in' })).toBeDisabled();
    expect(app.fake.requests).toHaveLength(0);
  });

  it('an answer signs in once and goes back to the class that asked for it (NA-04)', async () => {
    const browser = openBrowser({ returned: true });
    const app = createTestApp({
      browser,
      config: { organizationSlug: 'the-park' },
      routes: { 'POST /accounts/register': ok({}), 'GET /me': ok(me({})) },
    });
    render(<SignInScreen />, { wrapper: app.wrapper });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith(CLASS));
    expect(browser.signIn.finish).toHaveBeenCalledTimes(1);
    expect(mockRouter.push).not.toHaveBeenCalled();
    expect(app.fake.requests.map((r) => [r.route, r.headers.authorization])).toEqual([
      ['/accounts/register', 'Bearer access-token'],
      ['/me', 'Bearer access-token'],
    ]);
    expect(await browser.session.load()).toEqual({
      token: 'access-token',
      expiresAt: TOKEN.expiresAt,
      accountId,
      renewable: true,
    });
  });

  it('a new parent sets the account up first, which leads back to that class', async () => {
    const app = createTestApp({
      browser: openBrowser({ returned: true }),
      routes: { 'GET /me': ok(me({ person: null })) },
    });
    render(<SignInScreen />, { wrapper: app.wrapper });
    await waitFor(() =>
      expect(mockRouter.replace).toHaveBeenCalledWith({
        pathname: '/onboarding',
        params: { returnTo: CLASS },
      }),
    );
    expect(mockRouter.replace).toHaveBeenCalledTimes(1);
  });

  it('a browser that takes no cookies signs in until the page closes, and says so', async () => {
    const app = createTestApp({
      browser: openBrowser({ returned: true, cookies: false }),
      routes: { 'GET /me': ok(me({})) },
      toasts: true,
    });
    render(<SignInScreen />, { wrapper: app.wrapper });
    expect(await screen.findByText(COOKIES_REFUSED)).toBeOnTheScreen();
  });

  it('an answer that is refused, or for another attempt, says so and can be tried again', async () => {
    const browser = openBrowser({ returned: true });
    browser.signIn.finish.mockRejectedValue(new OidcError('response_mismatch', 'x'));
    const app = createTestApp({ browser });
    render(<SignInScreen />, { wrapper: app.wrapper });
    expect(await screen.findByTestId('sign-in-problem')).toHaveTextContent(
      'This sign-in could not be completed. Nothing was changed. Try again.',
    );
    expect(screen.getByRole('button', { name: 'Continue to sign-in' })).toBeEnabled();
    expect(mockRouter.replace).not.toHaveBeenCalled();
  });

  it('when the account cannot be read, the browser session is ended again', async () => {
    const browser = openBrowser({ returned: true });
    const app = createTestApp({
      browser,
      routes: { 'GET /me': () => apiError(503, 'INTEGRATION_UNAVAILABLE', {}) },
    });
    render(<SignInScreen />, { wrapper: app.wrapper });
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeOnTheScreen();
    expect(browser.api.end).toHaveBeenCalledTimes(1);
    expect(await browser.session.load()).toBeNull();
  });

  it('somebody who is signed in already does not stay on this page', async () => {
    const app = createTestApp({ browser: openBrowser({ signedIn: true }) });
    render(<SignInScreen />, { wrapper: app.wrapper });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/'));
  });
});

describe('a screen that needs the session, in a browser (§4.12, §4.13)', () => {
  const page = (
    <RequireSession what="your calendar">
      <Text>The calendar</Text>
    </RequireSession>
  );

  it('waits for the first answer after a reload instead of asking to sign in', async () => {
    const browser = openBrowser({ signedIn: true });
    let answer: () => void = () => undefined;
    browser.api.renew.mockReturnValue(new Promise((resolve) => (answer = () => resolve(TOKEN))));
    render(page, { wrapper: createTestApp({ browser }).wrapper });
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    act(() => answer());
    expect(await screen.findByText('The calendar')).toBeOnTheScreen();
  });

  it('during an outage it says so, asks again by itself, and then opens', async () => {
    jest.useFakeTimers();
    try {
      const browser = openBrowser({ signedIn: true });
      browser.api.renew.mockRejectedValue(new OidcError('provider_unavailable', 'down'));
      render(page, { wrapper: createTestApp({ browser }).wrapper });
      expect(await screen.findByText("We can't check your sign-in right now")).toBeOnTheScreen();
      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
      browser.api.renew.mockResolvedValue(TOKEN);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(UNDECIDED_RETRY_MS);
      });
      expect(await screen.findByText('The calendar')).toBeOnTheScreen();
    } finally {
      jest.useRealTimers();
    }
  });

  it('closes when another tab signs out, and opens when another tab signs in', async () => {
    const browser = openBrowser({ signedIn: true });
    render(page, { wrapper: createTestApp({ browser }).wrapper });
    expect(await screen.findByText('The calendar')).toBeOnTheScreen();
    browser.otherTab({ kind: 'signed_out' });
    expect(await screen.findByText('Sign in to see your calendar.')).toBeOnTheScreen();
    browser.otherTab({
      kind: 'signed_in',
      session: { token: 't', expiresAt: null, accountId, renewable: true },
    });
    expect(await screen.findByText('The calendar')).toBeOnTheScreen();
    browser.otherTab({ kind: 'ended' });
    expect(await screen.findByText('Your session ended')).toBeOnTheScreen();
  });
});
