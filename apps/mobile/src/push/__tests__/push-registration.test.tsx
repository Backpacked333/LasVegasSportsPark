/**
 * SPK-UX-001 "Push notification registration and preferences", SPK-COMMS-007, §4.13 "Native
 * permission explanations", §4.14, DEC-061: when the phone is asked, when this install is
 * registered with the API, and how signing out ends it.
 */
import { ApiError } from '@sportspark/api-client';
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { apiError } from '../../screens/account/__tests__/fixtures';
import { useApp } from '../../providers/AppProviders';
import {
  createTestApp,
  settleQueries,
  TEST_SESSION,
  type TestAppOptions,
} from '../../testing/test-app';
import { Button } from '../../ui/Button';
import { PushInvite } from '../PushInvite';
import { usePush, type PushState } from '../PushProvider';
import { FakePush } from '../testing';

const DEVICE = '0192f1a0-0000-7000-8000-00000000d001';
const ON = { on: true, accountId: TEST_SESSION.accountId };

const device = (over: Record<string, unknown> = {}) => ({
  id: DEVICE,
  personId: '0192f1a0-0000-7000-8000-0000000000p1',
  accountId: TEST_SESSION.accountId,
  platform: 'ios',
  tokenHint: 'a1b2',
  appVersion: '0.1.0',
  status: 'active',
  registeredAt: '2026-10-24T12:00:00.000Z',
  lastSeenAt: '2026-10-24T12:00:00.000Z',
  revokedAt: null,
  revokedReason: null,
  revision: 4,
  ...over,
});

let push: PushState;
function Harness() {
  push = usePush();
  const { signOut, session } = useApp();
  return (
    <>
      <PushInvite />
      <Button label={`Leave ${session.status}`} onPress={() => void signOut()} />
    </>
  );
}

function mount(options: TestAppOptions & { routes?: Record<string, FakeHandler> } = {}) {
  const app = createTestApp({
    ...options,
    routes: {
      'POST /me/push-devices': { status: 201, body: device() },
      'POST /me/push-devices/{id}/revoke': { status: 200, body: device({ status: 'revoked' }) },
      ...options.routes,
    },
  });
  render(<Harness />, { wrapper: app.wrapper });
  const sent = (route: string) =>
    app.fake.requests.filter((r) => r.method === 'POST' && r.route === route);
  return { app, sent };
}
const registrations = '/me/push-devices';
const revocations = '/me/push-devices/{id}/revoke';

describe('asking (§4.13)', () => {
  it('explains first; the phone is asked only after "Turn on notifications", then this install is registered', async () => {
    const fake = new FakePush();
    const { app, sent } = mount({ push: fake });
    fireEvent.press(await screen.findByRole('button', { name: 'Turn on notifications' }));
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    expect(fake.asked).toBe(1);
    expect(sent(registrations).map((r) => r.body)).toEqual([
      { platform: 'ios', token: 'ExponentPushToken[test-a1b2]', appVersion: '0.1.0' },
    ]);
    expect(app.pushChoiceStore.read()).toEqual(ON);
    expect(screen.queryByTestId('push-invite')).toBeNull();
  });

  it('before that nothing is asked and nothing is registered, also where the phone already allows it', async () => {
    const fake = new FakePush('granted');
    const { app, sent } = mount({ push: fake });
    expect(await screen.findByTestId('push-invite')).toBeOnTheScreen();
    await settleQueries(app.queryClient);
    expect(fake.asked).toBe(0);
    expect(sent(registrations)).toHaveLength(0);
  });

  it('"Not now" is kept for this account, and another account on the phone is asked for itself', async () => {
    const { app } = mount({ push: new FakePush() });
    fireEvent.press(await screen.findByRole('button', { name: 'Not now' }));
    expect(screen.queryByTestId('push-invite')).toBeNull();
    expect(app.pushChoiceStore.read()).toEqual({ ...ON, on: false });
    screen.unmount();
    mount({ push: new FakePush(), pushChoice: { on: false, accountId: 'another' } });
    expect(await screen.findByTestId('push-invite')).toBeOnTheScreen();
  });

  it('a refusal on the phone registers nothing and is not asked about again here', async () => {
    const fake = new FakePush();
    fake.answer = 'denied';
    const { sent } = mount({ push: fake });
    fireEvent.press(await screen.findByRole('button', { name: 'Turn on notifications' }));
    await waitFor(() => expect(push.status).toBe('denied'));
    expect(screen.queryByTestId('push-invite')).toBeNull();
    expect(sent(registrations)).toHaveLength(0);
  });

  it('a build that cannot notify, and a signed-out visitor, are never asked', async () => {
    const { app } = mount();
    await settleQueries(app.queryClient);
    expect(push.status).toBe('unavailable');
    expect(screen.queryByTestId('push-invite')).toBeNull();
  });
});

describe('keeping the registration right (SPK-UX-001)', () => {
  it('registers again when the app starts, once, and when the phone replaces its token', async () => {
    const fake = new FakePush('granted');
    const { sent } = mount({ push: fake, pushChoice: ON });
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    expect(sent(registrations)).toHaveLength(1);
    await fake.replaceToken('ExponentPushToken[next-c3d4]');
    await waitFor(() => expect(sent(registrations)).toHaveLength(2));
    expect(sent(registrations)[1]?.body).toMatchObject({ token: 'ExponentPushToken[next-c3d4]' });
  });

  it('waits for a connection, and tries again when the app comes back after a failure', async () => {
    let calls = 0;
    const { app, sent } = mount({
      push: new FakePush('granted'),
      pushChoice: ON,
      reachable: false,
      routes: {
        'POST /me/push-devices': () => {
          calls += 1;
          return calls === 1
            ? apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' })
            : fakeResponse(201, device());
        },
      },
    });
    await waitFor(() => expect(push.status).toBe('granted'));
    expect(sent(registrations)).toHaveLength(0);
    act(() => app.sources.setReachable(true));
    await waitFor(() => expect(push.failure?.error).toBeInstanceOf(ApiError));
    act(() => app.sources.setForeground(true));
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    expect(push.failure).toBeNull();
  });

  it('says when the phone gives no token, and "Try again" asks once more', async () => {
    const fake = new FakePush('granted');
    fake.pushToken = null;
    const { sent } = mount({ push: fake, pushChoice: ON });
    await waitFor(() => expect(push.failure).toEqual({ error: null }));
    expect(sent(registrations)).toHaveLength(0);
    fake.pushToken = 'ExponentPushToken[late-e5f6]';
    act(() => push.retry());
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
  });

  it('a notice that arrives while the app is open refreshes the inbox', async () => {
    const fake = new FakePush('granted');
    const { app } = mount({ push: fake });
    await waitFor(() => expect(push.status).toBe('granted'));
    const refreshed = jest.spyOn(app.queryClient, 'invalidateQueries');
    await fake.receive();
    expect(refreshed).toHaveBeenCalledWith({ queryKey: ['api', '/me/inbox'] });
    expect(refreshed).toHaveBeenCalledWith({ queryKey: ['api', '/me/inbox/unread-count'] });
  });
});

describe('ending it (SPK-IAM-006, §4.14)', () => {
  it('signing out ends the registration while the session still works, and the phone forgets its token', async () => {
    const fake = new FakePush('granted');
    const { app, sent } = mount({ push: fake, pushChoice: ON });
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    fireEvent.press(screen.getByRole('button', { name: 'Leave signed_in' }));
    expect(await screen.findByRole('button', { name: 'Leave signed_out' })).toBeOnTheScreen();
    const [revoked] = sent(revocations);
    expect(revoked?.params.id).toBe(DEVICE);
    expect(revoked?.body).toEqual({ reason: 'Signed out on this phone', expectedRevision: 4 });
    expect(revoked?.headers['authorization']).toBe('Bearer test-token');
    await waitFor(() => expect(fake.forgotten).toBe(1));
    expect(push.device).toBeNull();
    expect(await app.sessionStore.load()).toBeNull();
  });

  it('signing out without a connection still signs out, and the phone forgets its token', async () => {
    const fake = new FakePush('granted');
    mount({
      push: fake,
      pushChoice: ON,
      routes: {
        'POST /me/push-devices/{id}/revoke': () => Promise.reject(new TypeError('no network')),
      },
    });
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    fireEvent.press(screen.getByRole('button', { name: 'Leave signed_in' }));
    expect(await screen.findByRole('button', { name: 'Leave signed_out' })).toBeOnTheScreen();
    await waitFor(() => expect(fake.forgotten).toBe(1));
  });

  it('a phone nobody is signed in on forgets its token when the app opens', async () => {
    const fake = new FakePush('granted');
    const { sent } = mount({ push: fake, pushChoice: ON, session: null });
    await waitFor(() => expect(fake.forgotten).toBe(1));
    expect(sent(registrations)).toHaveLength(0);
  });

  it('turning it off stops the phone too, when this start never got a registration to end', async () => {
    // An earlier start registered this phone; now the API does not answer, so nothing says which
    // registration it was. "Off" still has to mean that nothing arrives here any more.
    const fake = new FakePush('granted');
    const { app, sent } = mount({
      push: fake,
      pushChoice: ON,
      routes: {
        'POST /me/push-devices': () =>
          apiError(500, 'INTERNAL_ERROR', { nextAction: 'retry_later' }),
      },
    });
    await waitFor(() => expect(push.failure?.error).toBeInstanceOf(ApiError));
    await act(() => push.turnOff());
    expect(fake.forgotten).toBe(1);
    expect(sent(revocations)).toHaveLength(0);
    expect(app.pushChoiceStore.read()).toEqual({ ...ON, on: false });
  });

  it('turning it off keeps it on, and says so, when the API could not be told', async () => {
    const fake = new FakePush('granted');
    const { app } = mount({
      push: fake,
      pushChoice: ON,
      routes: {
        'POST /me/push-devices/{id}/revoke': () =>
          apiError(500, 'INTERNAL_ERROR', { nextAction: 'retry_later' }),
      },
    });
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    let refused: unknown;
    await act(() => push.turnOff().catch((error: unknown) => void (refused = error)));
    expect(refused).toBeInstanceOf(ApiError);
    expect(fake.forgotten).toBe(0);
    expect(app.pushChoiceStore.read()).toEqual(ON);
    expect(push.device?.id).toBe(DEVICE);
  });

  it('turning it off here ends the registration and is remembered; one changed elsewhere is read again', async () => {
    let calls = 0;
    const { app, sent } = mount({
      push: new FakePush('granted'),
      pushChoice: ON,
      routes: {
        'GET /me/push-devices': { status: 200, body: { devices: [device({ revision: 9 })] } },
        'POST /me/push-devices/{id}/revoke': () => {
          calls += 1;
          return calls === 1
            ? apiError(409, 'STALE_REVISION', { nextAction: 'reload' })
            : fakeResponse(200, device({ status: 'revoked', revision: 10 }));
        },
      },
    });
    await waitFor(() => expect(push.device?.id).toBe(DEVICE));
    await act(() => push.turnOff());
    expect(
      sent(revocations).map((r) => (r.body as { expectedRevision: number }).expectedRevision),
    ).toEqual([4, 9]);
    expect(app.pushChoiceStore.read()).toEqual({ ...ON, on: false });
    expect(push.device).toBeNull();
    await settleQueries(app.queryClient);
    expect(sent(registrations)).toHaveLength(1);
  });
});
