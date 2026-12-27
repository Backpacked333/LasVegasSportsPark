/**
 * SCR-C-01 Onboarding and account verification (SPK-UX-001, SPK-IAM-001, SPK-IAM-002, §4.13,
 * §6.2 "Fresh installation", "Account verification", "Interrupted onboarding", DEC-018).
 */
import { fakeResponse } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Image } from 'expo-image';
import type * as ExpoRouter from 'expo-router';
import { useEffect } from 'react';
import { onboardingArtwork } from '../../../artwork/manifest';
import { clearLinkSecrets, holdLinkSecret, readLinkSecret } from '../../../links/link-secrets';
import { useApp, type AppContextValue } from '../../../providers/AppProviders';
import { createTestApp, dropAnswers, TEST_SESSION } from '../../../testing/test-app';
import { pickDate } from '../../../testing/ui';
import { holdSecretOf } from '../../link/LinkLandingScreen';
import {
  apiError,
  contactPoint,
  me,
  ok,
  person,
  personDetail,
  SELF,
  TOKEN,
} from '../../account/__tests__/fixtures';
import { OnboardingRoute, OnboardingScreen } from '../OnboardingScreen';
import { openSupportDetails } from '../../../testing/ui-surfaces';

let mockParams: Record<string, string> = {};
const mockReplace = jest.fn();
jest.mock('expo-router', () => {
  const actual = jest.requireActual<typeof ExpoRouter>('expo-router');
  return {
    ...actual,
    useLocalSearchParams: () => mockParams,
    useRouter: () => ({ ...actual.useRouter(), replace: mockReplace }),
  };
});

const SELF_PERSON = person(SELF, 'Alex', 'Morgan');

function claimAccepted() {
  return {
    claim: {
      id: '0192f1a0-0000-7000-8000-00000000e001',
      subjectPersonId: SELF,
      kind: 'self',
      requestedPermissions: [],
      status: 'accepted',
      expiresAt: '2026-10-30T10:00:00.000Z',
      acceptedAt: '2026-10-24T12:00:00.000Z',
      acceptedByPersonId: SELF,
      revokedAt: null,
      revision: 2,
      createdAt: '2026-10-20T10:00:00.000Z',
    },
    accountId: '0192f1a0-0000-7000-8000-0000000000aa',
    personId: SELF,
    relationship: null,
    grants: [],
  };
}

afterEach(() => {
  clearLinkSecrets();
  mockParams = {};
});

describe('SCR-C-01 OnboardingScreen', () => {
  it('signed out: shows every step as not started and offers sign-in and recovery (fresh installation)', async () => {
    const app = createTestApp({ session: null });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Step 1 of 3, Sign in, Not started')).toBeOnTheScreen();
    expect(screen.getByLabelText('Step 2 of 3, Your record, Not started')).toBeOnTheScreen();
    expect(screen.getByLabelText('Step 3 of 3, Email or phone, Not started')).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Recover an existing account' })).toBeOnTheScreen();
    expect(app.fake.requests).toHaveLength(0);
  });

  it('SPK-IAM-002: claims the desk-created record with the code from the link, then resumes at the next step', async () => {
    let linked = false;
    const app = createTestApp({
      routes: {
        'GET /me': () => fakeResponse(200, me({ person: linked ? SELF_PERSON : null })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
        'POST /claims/accept': () => {
          linked = true;
          return fakeResponse(200, claimAccepted());
        },
      },
    });
    holdLinkSecret('claim', TOKEN); // as the link landing does
    render(<OnboardingScreen claimToken={TOKEN} />, { wrapper: app.wrapper });

    expect(
      await screen.findByLabelText('Step 2 of 3, Your record, Not linked yet'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', TOKEN);
    fireEvent.press(screen.getByRole('button', { name: 'Claim record' }));

    expect(await screen.findByLabelText('Step 2 of 3, Your record, Linked')).toBeOnTheScreen();
    const claim = app.fake.requests.find((r) => r.method === 'POST');
    // §4.14: the code is a secret, so it travels in the body and never in the address.
    expect(claim?.route).toBe('/claims/accept');
    expect(claim?.body).toEqual({ token: TOKEN });
    expect(claim?.path).not.toContain(TOKEN);
    expect(claim?.headers['idempotency-key']).toBe('key-00000001');
    expect(await screen.findByRole('header', { name: 'Email or phone' })).toBeOnTheScreen();
    // The code that linked the account is used up: it is not offered again as a guardian claim.
    expect(screen.queryByRole('header', { name: 'Claim a record from the front desk' })).toBeNull();
    expect(readLinkSecret('claim')).toBeNull();
  });

  it('SPK-IAM-002: a pasted link works like the code it carries', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /claims/accept': () => fakeResponse(200, claimAccepted()),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(
      await screen.findByLabelText('Claim code'),
      `sportspark://link?to=claim&token=${TOKEN}`,
    );
    fireEvent.press(screen.getByRole('button', { name: 'Claim record' }));
    await waitFor(() =>
      expect(app.fake.requests.find((r) => r.route === '/claims/accept')?.body).toEqual({
        token: TOKEN,
      }),
    );
  });

  it('validation failure: an empty or malformed claim code is rejected before sending, and the input is kept', async () => {
    const app = createTestApp({ routes: { 'GET /me': ok(me({ person: null })) } });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    const field = await screen.findByLabelText('Claim code');
    fireEvent.press(screen.getByRole('button', { name: 'Claim record' }));
    expect(screen.getByText(/Enter the claim code\./)).toBeOnTheScreen();
    fireEvent.changeText(field, 'not a code!');
    fireEvent.press(screen.getByRole('button', { name: 'Claim record' }));
    expect(screen.getByText(/at least 16 letters/)).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', 'not a code!');
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('shows an unknown claim code (NOT_FOUND) as not recognised, without the code (§4.10)', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /claims/accept': () => apiError(404, 'NOT_FOUND', { nextAction: 'verify_reference' }),
      },
    });
    render(<OnboardingScreen claimToken={TOKEN} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Claim record' }));
    expect(await screen.findByLabelText('Claim code not recognised')).toBeOnTheScreen();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', TOKEN);
  });

  it('stale version: a claim code already used says so (INVALID_TRANSITION)', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /claims/accept': () =>
          apiError(409, 'INVALID_TRANSITION', {
            nextAction: 'reload_current_state',
            details: { machine: 'Claim', from: 'accepted', event: 'accept' },
          }),
      },
    });
    render(<OnboardingScreen claimToken={TOKEN} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Claim record' }));
    expect(await screen.findByLabelText('Claim code no longer open')).toBeOnTheScreen();
    expect(screen.getByText('This claim code has already been used.')).toBeOnTheScreen();
  });

  it('§4.9: "Check again" after INTEGRATION_UNAVAILABLE resends the same idempotency key', async () => {
    let calls = 0;
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /claims/accept': () => {
          calls += 1;
          return apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' });
        },
      },
    });
    render(<OnboardingScreen claimToken={TOKEN} />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Claim record' }));
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: INTEGRATION_UNAVAILABLE/)).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(calls).toBe(2));
    const keys = app.fake.requests
      .filter((r) => r.method === 'POST')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toEqual(['key-00000001', 'key-00000001']);
  });

  it('account verification: lists contact points as "Verification pending" or "Verified", with DEC-018 pending', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(
          personDetail(SELF_PERSON, [
            contactPoint(
              '0192f1a0-0000-7000-8000-00000000c101',
              SELF,
              'email',
              'alex@example.test',
              false,
            ),
            contactPoint(
              '0192f1a0-0000-7000-8000-00000000c102',
              SELF,
              'phone',
              '+1 555 0100',
              true,
            ),
          ]),
        ),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText('alex@example.test, Email, primary, Verification pending'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('+1 555 0100, Phone, primary, Verified')).toBeOnTheScreen();
    expect(screen.getByLabelText('Step 3 of 3, Email or phone, Verified')).toBeOnTheScreen();
    expect(
      screen.getByLabelText(
        'Verifying an email or phone in the app. Ask the front desk to help with your account for now.',
      ),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText('Decision: DEC-018')).toBeOnTheScreen();
    expect(screen.getByText('Your account is set up.')).toBeOnTheScreen();
  });

  it('adds an email unverified, as primary only when there is none of that kind; format errors stop it first', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
        'POST /people/{id}/contact-points': {
          status: 201,
          body: contactPoint(
            '0192f1a0-0000-7000-8000-00000000c103',
            SELF,
            'email',
            'alex@example.test',
            false,
          ),
        },
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    const field = await screen.findByLabelText('Email address');
    fireEvent.changeText(field, 'alex-at-example');
    fireEvent.press(screen.getByRole('button', { name: 'Add email' }));
    expect(screen.getByText(/in the form name@example.com/)).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);

    fireEvent.changeText(screen.getByLabelText('Email address'), ' alex@example.test ');
    fireEvent.press(screen.getByRole('button', { name: 'Add email' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(1),
    );
    const post = app.fake.requests.find((r) => r.method === 'POST');
    expect(post?.params.id).toBe(SELF);
    expect(post?.body).toEqual({
      kind: 'email',
      value: 'alex@example.test',
      isPrimary: true,
      verified: false,
    });
  });

  it('§4.9: Check again after no answer resends the same body and key, even after a refetch shows the new point', async () => {
    let posts = 0;
    let added = false;
    const point = contactPoint(
      '0192f1a0-0000-7000-8000-00000000c104',
      SELF,
      'email',
      'alex@example.test',
      false,
    );
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': () =>
          fakeResponse(
            200,
            personDetail(SELF_PERSON, added ? [{ ...point, isPrimary: true }] : []),
          ),
        'POST /people/{id}/contact-points': () => {
          posts += 1;
          added = true; // the first attempt reached the API; its answer is lost
          if (posts === 1) throw new TypeError('Network request failed');
          return fakeResponse(201, point);
        },
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByLabelText('Email address'), 'alex@example.test');
    fireEvent.press(screen.getByRole('button', { name: 'Add email' }));
    const retry = await screen.findByRole('button', { name: 'Check again' });
    // The request was sent and its answer lost: it may have been recorded, never "Something went
    // wrong" (§4.9, SPK-UX-008).
    expect(
      screen.getByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    // A reconnect or focus refetch now lists the new point, so a rebuilt body would say isPrimary false.
    await act(async () => {
      await app.queryClient.invalidateQueries({ queryKey: ['api', '/people/{id}'] });
    });
    fireEvent.press(retry);
    await waitFor(() => expect(posts).toBe(2));
    const sent = app.fake.requests.filter((r) => r.method === 'POST');
    expect(sent[1]?.headers['idempotency-key']).toBe(sent[0]?.headers['idempotency-key']);
    expect(sent[1]?.body).toEqual(sent[0]?.body);
    expect(sent[0]?.body).toMatchObject({ isPrimary: true });
  });

  it('shows the API VALIDATION_FAILED message at the field and keeps the input', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
        'POST /people/{id}/contact-points': () =>
          apiError(400, 'VALIDATION_FAILED', {
            message: 'The email address is not valid.',
            nextAction: 'correct_input',
          }),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByLabelText('Email address'), 'alex@example.test');
    fireEvent.press(screen.getByRole('button', { name: 'Add email' }));
    expect(await screen.findByText(/The email address is not valid\./)).toBeOnTheScreen();
    expect(screen.getByLabelText('Email address')).toHaveProp('value', 'alex@example.test');
  });

  it('a used or expired claim code from a link is forgotten, so the next visit does not prefill it', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /claims/accept': () =>
          apiError(409, 'INVALID_TRANSITION', {
            nextAction: 'reload_current_state',
            details: { machine: 'claim', from: 'expired', event: 'accept' },
          }),
      },
    });
    holdLinkSecret('claim', TOKEN);
    const view = render(<OnboardingRoute />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Claim record' }));
    expect(await screen.findByText(/This claim code has expired/)).toBeOnTheScreen();
    expect(readLinkSecret('claim')).toBeNull();
    view.unmount();
    render(<OnboardingRoute />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Claim code')).toHaveProp('value', '');
  });

  it('R3-SECURITY-07 §4.13: after a sign-out, the next account to sign in is not offered the previous person’s claim code', async () => {
    const app = createTestApp({ routes: { 'GET /me': ok(me({ person: null })) } });
    let controls: AppContextValue | null = null;
    function Device({ onboarding }: { onboarding: boolean }) {
      controls = useApp();
      return onboarding ? <OnboardingRoute /> : null;
    }
    const view = render(<Device onboarding={false} />, { wrapper: app.wrapper });
    await waitFor(() => expect(controls?.session.status).toBe('signed_in'));
    // Adult A opens the front desk's self-claim link (the link landing holds it, then opens setup).
    holdSecretOf({ to: 'claim', token: TOKEN });
    view.rerender(<Device onboarding />);
    expect(await screen.findByLabelText('Claim code')).toHaveProp('value', TOKEN);

    // A is interrupted and signs out; the setup screen stays where it is.
    await act(async () => {
      await controls?.signOut();
    });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeOnTheScreen();
    expect(readLinkSecret('claim')).toBeNull();

    // Adult B signs in with another account in the same app session.
    await act(async () => {
      await controls?.signIn({
        ...TEST_SESSION,
        token: 'other-token',
        accountId: '0192f1a0-0000-7000-8000-0000000000bb',
      });
    });
    expect(
      await screen.findByLabelText('Step 2 of 3, Your record, Not linked yet'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', '');
    expect(screen.queryByText('Filled in from the link you opened.')).toBeNull();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('NA-04 §4.13: a session that expires on the setup screen returns to the claim code when the same account signs in again', async () => {
    let expired = true;
    const app = createTestApp({
      routes: {
        'GET /me': () =>
          expired
            ? apiError(401, 'AUTHENTICATION_REQUIRED', { nextAction: 'authenticate' })
            : fakeResponse(200, me({ person: null })),
      },
    });
    let controls: AppContextValue | null = null;
    function Device({ onboarding }: { onboarding: boolean }) {
      controls = useApp();
      return onboarding ? <OnboardingRoute /> : null;
    }
    const view = render(<Device onboarding={false} />, { wrapper: app.wrapper });
    await waitFor(() => expect(controls?.session.status).toBe('signed_in'));
    // The stored session has quietly expired; the person opens the front desk's claim link.
    holdSecretOf({ to: 'claim', token: TOKEN });
    view.rerender(<Device onboarding />);
    expect(
      await screen.findByText('Your session ended. Sign in again to continue.'),
    ).toBeOnTheScreen();
    expect(readLinkSecret('claim')).toBeNull();

    // The same account signs in again: the setup screen is where they left it, code filled in.
    expired = false;
    await act(async () => {
      await controls?.signIn({ ...TEST_SESSION, token: 'renewed-token' });
    });
    expect(await screen.findByLabelText('Claim code')).toHaveProp('value', TOKEN);
    expect(screen.getByText('Filled in from the link you opened.')).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.method === 'POST')).toHaveLength(0);
  });

  it('R3-SECURITY-07 §4.13: after a session expires, another account signing in is not offered the claim code', async () => {
    let expired = true;
    const app = createTestApp({
      routes: {
        'GET /me': () =>
          expired
            ? apiError(401, 'AUTHENTICATION_REQUIRED', { nextAction: 'authenticate' })
            : fakeResponse(200, me({ person: null })),
      },
    });
    let controls: AppContextValue | null = null;
    function Device({ onboarding }: { onboarding: boolean }) {
      controls = useApp();
      return onboarding ? <OnboardingRoute /> : null;
    }
    const view = render(<Device onboarding={false} />, { wrapper: app.wrapper });
    await waitFor(() => expect(controls?.session.status).toBe('signed_in'));
    holdSecretOf({ to: 'claim', token: TOKEN });
    view.rerender(<Device onboarding />);
    expect(
      await screen.findByText('Your session ended. Sign in again to continue.'),
    ).toBeOnTheScreen();

    expired = false;
    await act(async () => {
      await controls?.signIn({
        ...TEST_SESSION,
        token: 'other-token',
        accountId: '0192f1a0-0000-7000-8000-0000000000bb',
      });
    });
    expect(
      await screen.findByLabelText('Step 2 of 3, Your record, Not linked yet'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', '');
    expect(screen.queryByText('Filled in from the link you opened.')).toBeNull();
    expect(readLinkSecret('claim')).toBeNull();
  });

  it('§4.13: a claim link opened while signed out is still offered once that person signs in', async () => {
    const app = createTestApp({ session: null, routes: { 'GET /me': ok(me({ person: null })) } });
    let controls: AppContextValue | null = null;
    function Device() {
      controls = useApp();
      return <OnboardingRoute />;
    }
    holdSecretOf({ to: 'claim', token: TOKEN });
    render(<Device />, { wrapper: app.wrapper });
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeOnTheScreen();
    await act(async () => {
      await controls?.signIn(TEST_SESSION);
    });
    expect(await screen.findByLabelText('Claim code')).toHaveProp('value', TOKEN);
    expect(screen.getByText('Filled in from the link you opened.')).toBeOnTheScreen();
  });

  it('offline: claiming is disabled, the code is kept and nothing is sent', async () => {
    const app = createTestApp({ routes: { 'GET /me': ok(me({ person: null })) } });
    render(<OnboardingScreen claimToken={TOKEN} />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Claim code')).toBeOnTheScreen();
    act(() => app.sources.setReachable(false));
    const button = screen.getByRole('button', { name: 'Claim record' });
    expect(button).toBeDisabled();
    expect(screen.getByText('Claiming needs a connection. Your code is kept.')).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', TOKEN);
  });

  it('§4.13: the last step asks only for a way to reach the person, and lets them carry on', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(await screen.findByText('Stay in touch')).toBeOnTheScreen();
    expect(screen.queryByText(/camera|notifications/iu)).toBeNull();
    expect(screen.getByRole('button', { name: 'Go to Home' })).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Continue where you were' })).toBeNull();
  });

  it.each([
    ['/registration/offering/swim', true],
    ['//elsewhere.example', false],
  ])(
    'NA-04: the last step leads back to what the person came for (%s: %s)',
    async (to, offered) => {
      mockParams = { returnTo: to };
      const app = createTestApp({
        routes: {
          'GET /me': ok(me({ person: SELF_PERSON })),
          'GET /people/{id}': ok(personDetail(SELF_PERSON)),
        },
      });
      render(<OnboardingScreen />, { wrapper: app.wrapper });
      expect(await screen.findByText('Stay in touch')).toBeOnTheScreen();
      const back = screen.queryByRole('button', { name: 'Continue where you were' });
      expect(back !== null).toBe(offered);
      if (back) {
        fireEvent.press(back);
        expect(mockReplace).toHaveBeenCalledWith(to);
      }
    },
  );

  it('shows the participant record step as linked once the API links the account (interrupted onboarding resumes)', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText('Step 3 of 3, Email or phone, Not added'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Step 2 of 3, Your record, Linked')).toBeOnTheScreen();
    expect(screen.queryByLabelText('Claim code')).toBeNull();
  });

  it('a claim link opened by a linked account offers the guardian claim; a code used to link the account is not offered again', async () => {
    holdLinkSecret('claim', TOKEN);
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByRole('header', { name: 'Claim a record from the front desk' }),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', TOKEN);
  });
});

/** "I'm new here", then the three facts the record needs. */
async function fillOwnRecord(given: string, family: string, born: string) {
  fireEvent.press(await screen.findByRole('tab', { name: "I'm new here" }));
  fireEvent.changeText(screen.getByLabelText('First name'), given);
  fireEvent.changeText(screen.getByLabelText('Last name'), family);
  pickDate(screen, 'Date of birth', born);
}

const createMyRecord = () =>
  fireEvent.press(screen.getByRole('button', { name: 'Create my record' }));

describe('SCR-C-01 someone new makes their own record (SPK-IAM-001, SPK-IAM-002, SPK-IAM-007)', () => {
  /** `POST /me/person` links the account; `GET /me` answers with the person from then on. */
  function newcomerApp(onCreate: () => void = () => undefined) {
    let linked = false;
    return createTestApp({
      routes: {
        'GET /me': () => fakeResponse(200, me({ person: linked ? SELF_PERSON : null })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
        'POST /me/person': () => {
          onCreate();
          linked = true;
          return fakeResponse(201, personDetail(SELF_PERSON));
        },
      },
    });
  }
  const posts = (app: ReturnType<typeof createTestApp>) =>
    app.fake.requests.filter((r) => r.method === 'POST');

  it('claiming comes first, so a record the desk already made is not made twice; both choices keep what was typed', async () => {
    const app = createTestApp({ routes: { 'GET /me': ok(me({ person: null })) } });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByLabelText('Claim code'), 'half-a-code');
    expect(screen.queryByLabelText('First name')).toBeNull();
    await fillOwnRecord('Taylor', 'Morgan', '1990-05-12');
    expect(screen.queryByLabelText('Claim code')).toBeNull();
    fireEvent.press(screen.getByRole('tab', { name: 'I have a claim code' }));
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', 'half-a-code');
    fireEvent.press(screen.getByRole('tab', { name: "I'm new here" }));
    expect(screen.getByLabelText('First name')).toHaveProp('value', 'Taylor');
    expect(screen.getByLabelText('Date of birth')).toHaveProp('value', '1990-05-12');
    expect(posts(app)).toHaveLength(0);
  });

  it('creates an adult record with one idempotency key, reads the account again and continues to email or phone', async () => {
    const app = newcomerApp();
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    await fillOwnRecord(' Taylor ', ' Morgan ', '1990-05-12');
    createMyRecord();

    expect(await screen.findByRole('header', { name: 'Email or phone' })).toBeOnTheScreen();
    expect(screen.getByLabelText('Step 2 of 3, Your record, Linked')).toBeOnTheScreen();
    expect(app.fake.requests.filter((r) => r.route === '/me').length).toBeGreaterThanOrEqual(2);
    expect(posts(app)).toHaveLength(1);
    expect(posts(app)[0]?.body).toEqual({
      givenName: 'Taylor',
      familyName: 'Morgan',
      dateOfBirth: '1990-05-12',
    });
    expect(posts(app)[0]?.headers['idempotency-key']).toBe('key-00000001');
  });

  it('forgets the claim link this account no longer needs before the linked step is shown', async () => {
    holdLinkSecret('claim', TOKEN);
    const app = newcomerApp();
    render(<OnboardingRoute />, { wrapper: app.wrapper });
    await fillOwnRecord('Taylor', 'Morgan', '1990-05-12');
    createMyRecord();

    expect(await screen.findByRole('header', { name: 'Email or phone' })).toBeOnTheScreen();
    expect(screen.queryByRole('header', { name: 'Claim a record from the front desk' })).toBeNull();
    expect(readLinkSecret('claim')).toBeNull();
  });

  it('keeps a newer claim link that arrived while the record was being made', async () => {
    holdLinkSecret('claim', TOKEN);
    const nextToken = 'ZyXwVuTsRqPoNmLkJiHgFeDcBa_9876543210-zyxw';
    const app = newcomerApp(() => holdLinkSecret('claim', nextToken));
    render(<OnboardingRoute />, { wrapper: app.wrapper });
    await fillOwnRecord('Taylor', 'Morgan', '1990-05-12');
    createMyRecord();

    expect(
      await screen.findByRole('header', { name: 'Claim a record from the front desk' }),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', nextToken);
    expect(readLinkSecret('claim')).toBe(nextToken);
  });

  it("SPK-IAM-005: the code of a child's record waits: make your own record, then claim the child's with the same code", async () => {
    let linked = false;
    const app = createTestApp({
      routes: {
        'GET /me': () => fakeResponse(200, me({ person: linked ? SELF_PERSON : null })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
        'POST /claims/accept': () =>
          apiError(403, 'ACCESS_DENIED', { details: { code: 'OWN_RECORD_REQUIRED' } }),
        'POST /me/person': () => {
          linked = true;
          return fakeResponse(201, personDetail(SELF_PERSON));
        },
      },
    });
    render(<OnboardingRoute />, { wrapper: app.wrapper });
    // Typed at the desk, not opened from a link: it must survive the next step all the same.
    fireEvent.changeText(await screen.findByLabelText('Claim code'), TOKEN);
    fireEvent.press(screen.getByRole('button', { name: 'Claim record' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Make my own record first' }));
    await fillOwnRecord('Taylor', 'Morgan', '1990-05-12');
    createMyRecord();

    expect(
      await screen.findByRole('header', { name: 'Claim a record from the front desk' }),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('Claim code')).toHaveProp('value', TOKEN);
  });

  it('shows the API adult-age refusal at the date, and keeps the input and the claim link', async () => {
    holdLinkSecret('claim', TOKEN);
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /me/person': () =>
          apiError(400, 'VALIDATION_FAILED', {
            details: { derivedKind: 'child', dateOfBirth: '2010-05-12' },
          }),
      },
    });
    render(<OnboardingRoute />, { wrapper: app.wrapper });
    await fillOwnRecord('Taylor', 'Morgan', '2010-05-12');
    createMyRecord();

    expect(await screen.findByText(/This record is for an adult\./)).toBeOnTheScreen();
    expect(screen.getByLabelText('First name')).toHaveProp('value', 'Taylor');
    expect(screen.getByLabelText('Last name')).toHaveProp('value', 'Morgan');
    expect(screen.getByLabelText('Date of birth')).toHaveProp('value', '2010-05-12');
    expect(readLinkSecret('claim')).toBe(TOKEN);
  });

  it('§4.9: checks an unknown outcome with the same body and key', async () => {
    const app = newcomerApp();
    dropAnswers(app, 'POST', /\/me\/person/, 1);
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    await fillOwnRecord('Taylor', 'Morgan', '1990-05-12');
    createMyRecord();

    expect(await screen.findByRole('button', { name: 'Check again' })).toBeOnTheScreen();
    expect(screen.getByLabelText('First name')).toHaveProp('value', 'Taylor');
    expect(screen.getByLabelText('Date of birth')).toHaveProp('value', '1990-05-12');
    fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByRole('header', { name: 'Email or phone' })).toBeOnTheScreen();
    expect(posts(app).map((r) => r.headers['idempotency-key'])).toEqual([
      'key-00000001',
      'key-00000001',
    ]);
    expect(posts(app)[0]?.body).toEqual(posts(app)[1]?.body);
  });

  it('SPK-IAM-002: a record the desk already keeps leads back to the claim code; nothing new is made', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: null })),
        'POST /me/person': () =>
          apiError(409, 'RESOURCE_CONFLICT', {
            details: { kind: 'email', resolution: 'claim_existing_record' },
          }),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    await fillOwnRecord('Dana', 'Desk', '1985-04-12');
    createMyRecord();
    fireEvent.press(await screen.findByRole('button', { name: 'Enter a claim code' }));
    expect(screen.getByLabelText('Claim code')).toBeOnTheScreen();
  });

  it('SPK-UX-008: signing out during account setup says it is under way while the API is still being told', async () => {
    const app = createTestApp({ routes: { 'GET /me': ok(me({ person: null })) } });
    let told = () => undefined as void;
    function Leaving() {
      const { beforeSignOut } = useApp();
      useEffect(
        () => beforeSignOut(() => new Promise<void>((resolve) => (told = resolve))),
        [beforeSignOut],
      );
      return <OnboardingScreen />;
    }
    render(<Leaving />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Sign out' }));
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeBusy();
    expect(await app.sessionStore.load()).not.toBeNull();
    await act(async () => told());
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeOnTheScreen();
    expect(await app.sessionStore.load()).toBeNull();
  });

  it('§4.13: an account with no record, or one that cannot be read, can always sign out; a linked one is not asked', async () => {
    for (const answer of [
      ok(me({ person: null })),
      () => apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
    ]) {
      const app = createTestApp({ routes: { 'GET /me': answer } });
      const view = render(<OnboardingScreen />, { wrapper: app.wrapper });
      fireEvent.press(await screen.findByRole('button', { name: 'Sign out' }));
      expect(await screen.findByRole('button', { name: 'Sign in' })).toBeOnTheScreen();
      expect(await app.sessionStore.load()).toBeNull();
      view.unmount();
    }
    const linked = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
      },
    });
    render(<OnboardingScreen />, { wrapper: linked.wrapper });
    expect(await screen.findByRole('header', { name: 'Email or phone' })).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });
});

describe('SCR-C-01 three illustrated steps (ADR-008, PA-11)', () => {
  function artworkOf(step: number) {
    return within(screen.getByTestId(`onboarding-step-${step}`)).UNSAFE_getByType(Image).props
      .source;
  }

  it('SPK-UX-001: signed out, the progress shows step 1 of 3, Sign in, with the welcome artwork', async () => {
    const app = createTestApp({ session: null });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Step 1 of 3, Sign in')).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Welcome to the park' })).toBeOnTheScreen();
    expect(screen.getByText('Sign in to start.')).toBeOnTheScreen();
    expect(artworkOf(1)).toBe(onboardingArtwork.welcome);
  });

  it('SPK-IAM-002: not linked yet, the progress shows step 2 of 3, Your record, with the family artwork', async () => {
    const app = createTestApp({ routes: { 'GET /me': ok(me({ person: null })) } });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Step 2 of 3, Your record')).toBeOnTheScreen();
    expect(screen.getByLabelText('Step 1 of 3, Sign in, Done')).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Link your record' })).toBeOnTheScreen();
    expect(
      screen.getByText(
        'If the front desk already keeps a record for you, link it with the claim code they gave you. New to the park? Make your own record.',
      ),
    ).toBeOnTheScreen();
    expect(artworkOf(2)).toBe(onboardingArtwork.family);
  });

  it('SPK-IAM-001: linked, the progress shows step 3 of 3, Email or phone, with the pass artwork', async () => {
    const app = createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok(personDetail(SELF_PERSON)),
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Step 3 of 3, Email or phone')).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Stay in touch' })).toBeOnTheScreen();
    expect(artworkOf(3)).toBe(onboardingArtwork.pass);
    // One step is shown at a time.
    expect(screen.queryByTestId('onboarding-step-1')).toBeNull();
    expect(screen.queryByTestId('onboarding-step-2')).toBeNull();
  });
});

describe('SCR-C-01 managing contact points (SPK-IAM-001; make primary, remove)', () => {
  const PRIMARY = '0192f1a0-0000-7000-8000-00000000c201';
  const SECOND = '0192f1a0-0000-7000-8000-00000000c202';

  function points(primaryId = PRIMARY) {
    return [
      {
        ...contactPoint(PRIMARY, SELF, 'email', 'alex@example.test', true),
        isPrimary: primaryId === PRIMARY,
      },
      {
        ...contactPoint(SECOND, SELF, 'email', 'alex.work@example.test', false),
        isPrimary: primaryId === SECOND,
      },
    ];
  }

  function contactsApp(routes: Record<string, unknown> = {}) {
    return createTestApp({
      routes: {
        'GET /me': ok(me({ person: SELF_PERSON })),
        'GET /people/{id}': ok({ ...personDetail(SELF_PERSON, points()), revision: 4 }),
        ...(routes as Record<string, never>),
      },
    });
  }

  it('makes a contact point the primary one of its kind with the person revision', async () => {
    let primary = PRIMARY;
    const app = contactsApp({
      'GET /people/{id}': () =>
        fakeResponse(200, { ...personDetail(SELF_PERSON, points(primary)), revision: 4 }),
      'POST /people/{id}/contact-points/{contactPointId}/make-primary': () => {
        primary = SECOND;
        return fakeResponse(200, points(SECOND)[1]);
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    // The primary one offers no "Make primary".
    expect(
      await screen.findByRole('button', { name: 'Remove alex@example.test' }),
    ).toBeOnTheScreen();
    expect(
      screen.queryByRole('button', { name: 'Make alex@example.test the primary email' }),
    ).toBeNull();
    fireEvent.press(
      screen.getByRole('button', { name: 'Make alex.work@example.test the primary email' }),
    );
    expect(
      await screen.findByLabelText('alex.work@example.test, Email, primary, Verification pending'),
    ).toBeOnTheScreen();
    const post = app.fake.requests.find((r) => r.method === 'POST');
    expect(post?.params).toEqual({ id: SELF, contactPointId: SECOND });
    expect(post?.body).toEqual({ expectedRevision: 4 });
    expect(post?.headers['idempotency-key']).toBe('key-00000001');
  });

  it('removes a contact point only after a confirmation, with the person revision', async () => {
    let removed = false;
    const app = contactsApp({
      'GET /people/{id}': () =>
        fakeResponse(200, {
          ...personDetail(SELF_PERSON, removed ? points().slice(0, 1) : points()),
          revision: 4,
        }),
      'POST /people/{id}/contact-points/{contactPointId}/remove': () => {
        removed = true;
        return fakeResponse(200, { removedContactPointId: SECOND });
      },
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Remove alex.work@example.test' }));
    expect(screen.getByText(/Messages and invitations will no longer use it/)).toBeOnTheScreen();
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);
    fireEvent.press(
      screen.getByRole('button', { name: 'Confirm removing alex.work@example.test' }),
    );
    // A boolean, so a failed poll does not print the whole element tree (slow).
    await waitFor(() =>
      expect(screen.queryByTestId(`contact-point-${SECOND}`) === null).toBe(true),
    );
    const post = app.fake.requests.find((r) => r.method === 'POST');
    expect(post?.route).toBe('/people/{id}/contact-points/{contactPointId}/remove');
    expect(post?.body).toEqual({ expectedRevision: 4 });
  });

  it('validation failure: the only verified contact is kept (LAST_VERIFIED_CONTACT), with the API reason', async () => {
    const app = contactsApp({
      'POST /people/{id}/contact-points/{contactPointId}/remove': () =>
        apiError(400, 'VALIDATION_FAILED', {
          message:
            'The only verified contact point of a person with an account cannot be removed; verify another one first.',
          nextAction: 'correct_input',
          details: { code: 'LAST_VERIFIED_CONTACT', contactPointId: PRIMARY },
        }),
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Remove alex@example.test' }));
    fireEvent.press(screen.getByRole('button', { name: 'Confirm removing alex@example.test' }));
    expect(await screen.findByLabelText('This contact cannot be removed')).toBeOnTheScreen();
    expect(screen.getByText(/verify another one first/)).toBeOnTheScreen();
    expect(screen.getByTestId(`contact-point-${PRIMARY}`)).toBeOnTheScreen();
  });

  it('stale version: STALE_REVISION offers Reload, which reads the record again', async () => {
    const app = contactsApp({
      'POST /people/{id}/contact-points/{contactPointId}/make-primary': () =>
        apiError(409, 'STALE_REVISION', { nextAction: 'reload_and_retry' }),
    });
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    fireEvent.press(
      await screen.findByRole('button', { name: 'Make alex.work@example.test the primary email' }),
    );
    expect(await screen.findByRole('button', { name: 'Reload' })).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: STALE_REVISION/)).toBeOnTheScreen();
    const reads = () => app.fake.requests.filter((r) => r.route === '/people/{id}').length;
    const before = reads();
    fireEvent.press(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    await waitFor(() =>
      expect(screen.queryByText(/Error code: STALE_REVISION/) === null).toBe(true),
    );
  });

  it('offline: making primary and removing are disabled', async () => {
    const app = contactsApp();
    render(<OnboardingScreen />, { wrapper: app.wrapper });
    const remove = await screen.findByRole('button', { name: 'Remove alex@example.test' });
    act(() => app.sources.setReachable(false));
    expect(remove).toBeDisabled();
    expect(
      screen.getByRole('button', { name: 'Make alex.work@example.test the primary email' }),
    ).toBeDisabled();
  });
});
