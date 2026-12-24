/**
 * DEC-061, SPK-UX-001, §4.13, §4.14: the real notification module behind `DevicePush`, with the
 * module itself replaced by a double.
 */
import { createExpoPush, NOTICES_CHANNEL } from '../expo-push';
import { NOTICES_CHANNEL as CONFIGURED_CHANNEL } from '../../../app.config';

type Listener = (event: never) => void;

function fakeModule(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const listeners: Record<string, Listener> = {};
  const listen = (name: string) => (listener: Listener) => {
    listeners[name] = listener;
    return { remove: () => calls.push(`stop ${name}`) };
  };
  const module = {
    IosAuthorizationStatus: { PROVISIONAL: 3, EPHEMERAL: 4 },
    AndroidImportance: { HIGH: 6 },
    AndroidNotificationVisibility: { PRIVATE: 2 },
    setNotificationHandler: jest.fn(),
    setNotificationChannelAsync: jest.fn(async (id: string) => void calls.push(`channel ${id}`)),
    getPermissionsAsync: jest.fn(async () => ({ granted: false, status: 'undetermined' })),
    requestPermissionsAsync: jest.fn(async () => {
      calls.push('ask');
      return { granted: true, status: 'granted' };
    }),
    getExpoPushTokenAsync: jest.fn(async () => ({ type: 'expo', data: 'ExponentPushToken[x]' })),
    setAutoServerRegistrationEnabledAsync: jest.fn(
      async (on: boolean) => void calls.push(`auto ${on}`),
    ),
    unregisterForNotificationsAsync: jest.fn(async () => void calls.push('unregister')),
    dismissAllNotificationsAsync: jest.fn(async () => void calls.push('dismiss')),
    addPushTokenListener: listen('token'),
    addNotificationReceivedListener: listen('received'),
    addNotificationResponseReceivedListener: listen('opened'),
    getLastNotificationResponse: jest.fn(() => null),
    clearLastNotificationResponse: jest.fn(),
    ...over,
  };
  return { module, calls, listeners };
}
const create = (fake: ReturnType<typeof fakeModule>, platform: 'ios' | 'android' = 'android') =>
  createExpoPush('project-1', platform, async () => fake.module as never);
const settled = () => new Promise((resolve) => setImmediate(resolve));
const response = (identifier: string, data: Record<string, unknown> | null) =>
  ({ notification: { request: { identifier, content: { data } } } }) as never;

describe('permission', () => {
  it.each([
    [{ granted: true, status: 'granted' }, 'granted'],
    [{ granted: false, status: 'undetermined', ios: { status: 3 } }, 'granted'],
    [{ granted: false, status: 'undetermined' }, 'undetermined'],
    [{ granted: false, status: 'denied', canAskAgain: true }, 'undetermined'],
    [{ granted: false, status: 'denied', canAskAgain: false }, 'denied'],
  ])('%j reads as %s', async (answer, expected) => {
    const fake = fakeModule({ getPermissionsAsync: async () => answer });
    expect(await create(fake).status()).toBe(expected);
  });

  it('makes the Android channel before asking, hidden on a locked screen that hides content', async () => {
    const fake = fakeModule();
    expect(await create(fake).request()).toBe('granted');
    expect(fake.calls).toEqual([`channel ${NOTICES_CHANNEL}`, 'ask']);
    expect(fake.module.setNotificationChannelAsync).toHaveBeenCalledWith(
      NOTICES_CHANNEL,
      expect.objectContaining({ lockscreenVisibility: 2 }),
    );
    expect(NOTICES_CHANNEL).toBe(CONFIGURED_CHANNEL);
  });

  it('is unavailable, not a crash, where the module cannot be loaded', async () => {
    const push = createExpoPush('project-1', 'ios', () => Promise.reject(new Error('no module')));
    expect(await push.status()).toBe('unavailable');
    expect(await push.token()).toBeNull();
    await push.forget();
  });
});

describe('token (§4.14)', () => {
  it('belongs to the configured project, and is null when the service does not answer', async () => {
    const fake = fakeModule();
    expect(await create(fake, 'ios').token()).toBe('ExponentPushToken[x]');
    expect(fake.module.getExpoPushTokenAsync).toHaveBeenCalledWith({ projectId: 'project-1' });
    expect(fake.calls).toEqual([]);
    fake.module.getExpoPushTokenAsync.mockRejectedValueOnce(new Error('offline'));
    expect(await create(fake, 'ios').token()).toBeNull();
  });

  it('is reported as changed only when it is another one', async () => {
    const fake = fakeModule();
    const changed = jest.fn();
    create(fake).onTokenChange(changed);
    await settled();
    const report = fake.listeners['token'] as unknown as (event: { data: string }) => void;
    report({ data: 'one' });
    report({ data: 'one' });
    expect(changed).not.toHaveBeenCalled();
    report({ data: 'two' });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('is forgotten for good: the notices still showing go, and the library stops renewing it before the phone drops it', async () => {
    const fake = fakeModule();
    await create(fake).forget();
    expect(fake.calls).toEqual(['dismiss', 'auto false', 'unregister']);
  });
});

describe('taps', () => {
  it('reports the tap that started the app once, then each later one with its link', async () => {
    const first = response('n1', { link: 'sportspark://link?to=inbox' });
    const fake = fakeModule({ getLastNotificationResponse: () => first });
    const opened = jest.fn();
    const stop = create(fake).onOpened(opened);
    await settled();
    const tap = fake.listeners['opened'] as unknown as (event: never) => void;
    tap(first);
    tap(response('n2', null));
    tap(response('n3', { link: 7 }));
    expect(opened.mock.calls).toEqual([['sportspark://link?to=inbox'], [null], [null]]);
    stop();
    expect(fake.calls).toContain('stop opened');
  });
});
