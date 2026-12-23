/**
 * Notices through the Expo push service (DEC-061; the sending side is the API's push adapter).
 *
 * The module is loaded on first use, so only a build that can receive notices ever touches it. The
 * token goes to the API and is never stored or logged here (§4.14). The Android channel is made
 * before the phone's question is asked, because Android 13 does not ask without one; it hides the
 * text on a locked screen when the person's phone hides private content.
 */
import type * as ExpoNotifications from 'expo-notifications';
import type { DevicePush, PushPermissionStatus } from './device-push';

type Notifications = typeof ExpoNotifications;

/** The Android channel of every notice; app.config.ts names it as the default one. */
export const NOTICES_CHANNEL = 'notices';

export function createExpoPush(
  projectId: string,
  platform: 'ios' | 'android',
  load: () => Promise<Notifications> = () => import('expo-notifications'),
): DevicePush {
  let ready: Promise<Notifications> | null = null;
  const module = () =>
    (ready ??= load().then((n) => {
      // A notice that arrives while the app is open is shown like any other; the badge on the app's
      // icon stays the phone's own.
      n.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true,
          shouldShowList: true,
          shouldPlaySound: true,
          shouldSetBadge: false,
        }),
      });
      return n;
    }));

  const statusOf = (
    n: Notifications,
    answer: Awaited<ReturnType<Notifications['getPermissionsAsync']>>,
  ): PushPermissionStatus => {
    const ios = answer.ios?.status;
    if (
      answer.granted ||
      ios === n.IosAuthorizationStatus.PROVISIONAL ||
      ios === n.IosAuthorizationStatus.EPHEMERAL
    ) {
      return 'granted';
    }
    // Android says "denied" before the question was ever put, but that it may still be asked.
    return answer.status === 'undetermined' || answer.canAskAgain ? 'undetermined' : 'denied';
  };

  const channel = (n: Notifications) =>
    platform === 'android'
      ? n.setNotificationChannelAsync(NOTICES_CHANNEL, {
          name: 'Notices',
          importance: n.AndroidImportance.HIGH,
          lockscreenVisibility: n.AndroidNotificationVisibility.PRIVATE,
        })
      : Promise.resolve(null);

  /** Subscribes once the module is loaded; the returned function also works before that. */
  const listen = (subscribe: (n: Notifications) => { remove(): void }) => {
    let subscription: { remove(): void } | null = null;
    let stopped = false;
    module().then(
      (n) => {
        if (!stopped) subscription = subscribe(n);
      },
      () => undefined,
    );
    return () => {
      stopped = true;
      subscription?.remove();
    };
  };

  return {
    async status() {
      try {
        const n = await module();
        return statusOf(n, await n.getPermissionsAsync());
      } catch {
        return 'unavailable';
      }
    },
    async request() {
      try {
        const n = await module();
        await channel(n);
        return statusOf(n, await n.requestPermissionsAsync());
      } catch {
        return 'unavailable';
      }
    },
    async token() {
      try {
        const n = await module();
        await channel(n);
        return (await n.getExpoPushTokenAsync({ projectId })).data;
      } catch {
        // No connection, a simulator, or a service that does not answer: tried again later.
        return null;
      }
    },
    async forget() {
      try {
        const n = await module();
        // The notices still showing are somebody's: the next person to hold the phone reads none.
        await n.dismissAllNotificationsAsync().catch(() => undefined);
        // First, or the library would hand the phone's next token to the push service by itself.
        await n.setAutoServerRegistrationEnabledAsync(false);
        await n.unregisterForNotificationsAsync();
      } catch {
        // Tried again the next time the app opens signed out.
      }
    },
    onTokenChange(listener) {
      // The phone also reports its token every time it is asked for one: only another one counts.
      let last: string | null = null;
      return listen((n) =>
        n.addPushTokenListener(({ data }) => {
          const next = JSON.stringify(data);
          const changed = last !== null && last !== next;
          last = next;
          if (changed) listener();
        }),
      );
    },
    onReceived: (listener) => listen((n) => n.addNotificationReceivedListener(() => listener())),
    onOpened(listener) {
      const opened = new Set<string>();
      return listen((n) => {
        const open = (response: ExpoNotifications.NotificationResponse) => {
          const { identifier, content } = response.notification.request;
          // The tap that started the app is reported twice on some phones.
          if (opened.has(identifier)) return;
          opened.add(identifier);
          n.clearLastNotificationResponse();
          const link = content.data?.['link'];
          listener(typeof link === 'string' ? link : null);
        };
        const subscription = n.addNotificationResponseReceivedListener(open);
        const first = n.getLastNotificationResponse();
        if (first) open(first);
        return subscription;
      });
    },
  };
}
