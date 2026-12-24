import { fakeResponse, type FakeRequest } from '@sportspark/api-client/testing';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGotrueAccountService } from '../../../account/gotrue-account-service';
import { createDirectSignIn } from '../../../session/direct-sign-in';
import type { ManagedSignIn } from '../../../session/managed-sign-in';
import { APP_CODE, createSignInService } from '../../../testing/sign-in-service';
import { createTestApp, staffMe, type TestAppOptions } from '../../../testing/test-app';

const EMAIL = 'alex@example.test';
const PASSWORD = 'four words make one';

/** `GET /me` as the API answers it: a role that needs the second step is held back without it. */
function meFor(kind: 'general_manager' | 'customer') {
  return (request: FakeRequest) => {
    const stepped = (request.headers['authorization'] ?? '').startsWith('Bearer aal2.');
    const answer = staffMe(undefined, kind !== 'customer' && stepped ? 'staff' : 'customer');
    if (kind !== 'customer' && !stepped) {
      Object.assign(answer.body.principal, { secondStepRequired: true });
    }
    return fakeResponse(answer.status, answer.body);
  };
}

function open(path: string, options: TestAppOptions & { authenticator?: boolean } = {}) {
  const service = createSignInService();
  service.addUser(EMAIL, PASSWORD, { authenticator: options.authenticator });
  const accounts = createGotrueAccountService(service.options);
  const app = createTestApp({
    session: null,
    ...options,
    routes: {
      'GET /me': meFor('general_manager'),
      'POST /accounts/register': { status: 200, body: {} },
      ...options.routes,
    },
  });
  app.services.directSignIn = createDirectSignIn(accounts, app.sessionStore, service.now);
  render(app.at(path));
  return { app, service, user: userEvent.setup() };
}
type Opened = ReturnType<typeof open>;

async function signIn({ user }: Opened) {
  await user.type(await screen.findByLabelText('Email address'), EMAIL);
  await user.type(screen.getByLabelText('Password'), PASSWORD);
  // The development sign-in of a test build has a button of the same name.
  const form = within(screen.getByRole('form', { name: 'Sign in' }));
  await user.click(form.getByRole('button', { name: 'Sign in' }));
}

afterEach(() => vi.restoreAllMocks());

describe("staff sign-in on the site's own page (§4.13, §4.14, DEC-018, DEC-091)", () => {
  it('§4.14: asks a privileged role for the second step, sets it up, and opens the page first asked for', async () => {
    const opened = open('/people', { config: { organizationSlug: 'the-park' } });
    const { app, service, user } = opened;
    await signIn(opened);
    expect(await screen.findByRole('heading', { name: 'One more step' })).toBeInTheDocument();
    // Signed in with the password only: nothing of the dashboard was asked for.
    expect((await app.sessionStore.load())?.token).toMatch(/^aal1\./);
    expect(app.fake.requests.map((r) => r.path)).not.toContain('/people');

    await user.click(await screen.findByRole('button', { name: 'Set up my authenticator app' }));
    expect(
      await screen.findByRole('img', { name: 'Picture to scan with your authenticator app' }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('authenticator-key')).toHaveTextContent(
      'JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP',
    );
    await user.type(screen.getByLabelText('Code'), '000000');
    await user.click(screen.getByRole('button', { name: 'Finish' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Codes change every 30 seconds');
    await user.clear(screen.getByLabelText('Code'));
    await user.type(screen.getByLabelText('Code'), APP_CODE);
    await user.click(screen.getByRole('button', { name: 'Finish' }));

    expect(await screen.findByRole('heading', { name: 'People and families' })).toBeInTheDocument();
    const session = await app.sessionStore.load();
    expect(session?.token).toMatch(/^aal2\./);
    expect(session?.accountId).toBe(staffMe().body.principal.accountId);
    // The key is gone with the page: nothing keeps it.
    expect(document.body.textContent).not.toContain('JBSW');
    expect(JSON.stringify(session)).not.toContain('JBSW');
    expect(service.users[0]?.factors).toHaveLength(1);
  });

  it('asks for the code when the app is set up, and says what to do about a lost phone', async () => {
    const opened = open('/', { authenticator: true });
    await signIn(opened);
    const { user } = opened;
    await user.type(
      await screen.findByLabelText('Code'),
      `${APP_CODE.slice(0, 3)} ${APP_CODE.slice(3)}`,
    );
    expect(screen.getByText('Lost your phone, or a new one?')).toBeInTheDocument();
    expect(
      screen.getByText(/ask another administrator to reset your second step/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
  });

  it('a session whose role was given later is led to the second step, not to a refusal', async () => {
    let given = false;
    const { app, user } = open('/today', {
      session: { token: 'aal1.x.y', expiresAt: null, accountId: null, refreshToken: 'r' },
      routes: {
        'GET /me': (request) =>
          given ? meFor('general_manager')(request) : fakeResponse(200, staffMe().body),
      },
    });
    await screen.findByText('General manager');
    given = true;
    app.fake.set('GET /notifications', {
      status: 403,
      body: {
        code: 'SECOND_STEP_REQUIRED',
        message: 'Sign in with the second step.',
        correlationId: 'c-1',
        nextAction: 'complete_second_step',
      },
    });
    await user.click(screen.getByRole('link', { name: 'Communications' }));
    expect(await screen.findByRole('heading', { name: 'One more step' })).toBeInTheDocument();
  });

  it('§4.14: signing out clears this browser at once and ends the session at the service', async () => {
    const opened = open('/today', { authenticator: true });
    await signIn(opened);
    const { app, service, user } = opened;
    await user.type(await screen.findByLabelText('Code'), APP_CODE);
    await user.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: 'Today' });
    expect(service.sessions).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: /Sign out/ }));
    expect(await screen.findByLabelText('Email address')).toHaveValue('');
    expect(await app.sessionStore.load()).toBeNull();
    await waitFor(() => expect(service.sessions).toHaveLength(0));
  });

  it('an account the API does not know keeps nothing: not here, and no session at the service', async () => {
    const opened = open('/sign-in', {
      routes: {
        'GET /me': {
          status: 401,
          body: {
            code: 'AUTHENTICATION_REQUIRED',
            message: 'No active account matches this token.',
            correlationId: 'c-1',
            nextAction: 'sign_in',
          },
        },
      },
    });
    await signIn(opened);
    expect(await screen.findByText('No staff account for this sign-in')).toBeInTheDocument();
    expect(await opened.app.sessionStore.load()).toBeNull();
    await waitFor(() => expect(opened.service.sessions).toHaveLength(0));
    await opened.user.click(screen.getByRole('button', { name: 'Sign in with another account' }));
    expect(await screen.findByLabelText('Email address')).toBeInTheDocument();
  });

  it('SPK-IAM-004: an invited person makes an account beside their invitation', async () => {
    open('/accept-invitation', { routes: { 'GET /me': meFor('customer') } });
    expect(
      await screen.findByText(/If you have no account yet, create one with that address/),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create an account' })).toBeInTheDocument();
  });

  it('with a provider that has its own pages, the second step is asked for there', async () => {
    const start = vi.fn(async () => undefined);
    const managed: ManagedSignIn = {
      start,
      complete: vi.fn(),
      renew: vi.fn(),
      signOut: vi.fn(async () => true),
    };
    const app = createTestApp({
      managedSignIn: managed,
      routes: { 'GET /me': meFor('general_manager') },
    });
    render(app.at('/people'));
    expect(await screen.findByText(/Sign in again, and enter the code/)).toBeInTheDocument();
    await act(async () => {
      screen.getByRole('button', { name: 'Continue to sign-in' }).click();
    });
    expect(start).toHaveBeenCalledWith('/people');
  });

  it('nobody without such a role stays on the page', async () => {
    const app = createTestApp();
    render(app.at('/sign-in/second-step'));
    expect(await screen.findByRole('heading', { name: 'Today' })).toBeInTheDocument();
  });
});
