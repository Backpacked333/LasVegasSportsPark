/**
 * SCR-C-36 Preferences (SPK-UX-001 push registration and preferences, SPK-COMMS-001,
 * SPK-COMMS-007 "Essential operational communications and promotional preferences must be
 * separately represented", SPK-COMMS-008 private calendar feeds, DEC-062, POL-024).
 */
import { fakeResponse } from '@sportspark/api-client/testing';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { Linking, Platform, Share } from 'react-native';
import {
  createTestApp,
  dropAnswers,
  TEST_SESSION,
  type TestAppOptions,
} from '../../../testing/test-app';
import {
  apiError,
  CHILD,
  me,
  namesRoute,
  ok,
  person,
  SELF,
} from '../../account/__tests__/fixtures';
import { FEED_REVOKED_TEXT, feedUrl, WITHHELD_REVOKE_REASON } from '../CalendarFeedsSection';
import { PreferencesScreen } from '../PreferencesScreen';
import { FakePush } from '../../../push/testing';
import { openSupportDetails } from '../../../testing/ui-surfaces';

type Pref = {
  channel: 'in_app' | 'push' | 'email' | 'sms';
  category: 'operational' | 'promotional';
  enabled: boolean;
  stored: boolean;
  locked: boolean;
  updatedAt: string | null;
};

function prefs(overrides: Partial<Record<string, Partial<Pref>>> = {}) {
  const rows: Pref[] = [];
  for (const category of ['operational', 'promotional'] as const) {
    for (const channel of ['in_app', 'push', 'email', 'sms'] as const) {
      const locked = category === 'operational' && channel === 'in_app';
      rows.push({
        channel,
        category,
        enabled:
          channel === 'in_app' ||
          channel === 'email' ||
          (category === 'operational' && channel === 'push'),
        stored: false,
        locked,
        updatedAt: null,
        ...overrides[`${category}:${channel}`],
      });
    }
  }
  return { personId: SELF, preferences: rows };
}

const TEST_REVOKED_AT = '2026-10-24T11:00:00.000Z';
const FEED = {
  id: '0192f1a0-0000-7000-8000-00000000f101',
  personId: SELF,
  label: 'Family',
  scope: { subjectPersonIds: [CHILD] },
  lastAccessedAt: null,
  accessCount: 0,
  revokedAt: null,
  revision: 3,
  createdAt: '2026-10-20T10:00:00.000Z',
};

function prefsApp(
  routes: Record<string, unknown> = {},
  reachable = true,
  phone: Pick<TestAppOptions, 'push' | 'pushChoice'> = {},
) {
  return createTestApp({
    reachable,
    ...phone,
    routes: {
      'GET /me/communication-preferences': ok(prefs()),
      'GET /me/calendar-feeds': ok({ feeds: [] }),
      'GET /me': ok(me({ authorities: [{ subjectPersonId: CHILD, permissions: ['view'] }] })),
      'GET /person-names': namesRoute([person(CHILD, 'Sam', 'Morgan', 'child')]),
      'GET /me/push-devices': ok({ devices: [] }),
      ...(routes as Record<string, never>),
    },
  });
}

describe('SCR-C-36 PreferencesScreen', () => {
  it('SPK-COMMS-007: shows essential and promotional preferences separately; in-app essential notices are always on, not a switch', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'Essential notices' })).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Promotional messages' })).toBeOnTheScreen();
    const locked = screen.getByTestId('pref-operational:in_app');
    expect(locked).toHaveProp(
      'accessibilityLabel',
      'In the app, Essential notices always appear in the app and cannot be switched off., Always on',
    );
    expect(screen.queryByRole('switch', { name: 'In the app for essential notices' })).toBeNull();
    expect(
      screen.getByRole('switch', { name: 'In the app for promotional messages' }),
    ).toBeChecked();
    // PA-11: channels not decided yet (DEC-062, DEC-020) are hidden; only the app's own rows show
    expect(
      screen.queryByRole('switch', { name: 'Push notifications for essential notices' }),
    ).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Email for promotional messages' })).toBeNull();
    expect(
      screen.queryByRole('switch', { name: 'Text messages (SMS) for essential notices' }),
    ).toBeNull();
    expect(screen.getAllByText('On. Facility default').length).toBeGreaterThan(0);
  });

  it('Appearance: the Legends mode switch is offered first and is not sent to the API', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(screen.getByRole('header', { name: 'Appearance' })).toBeOnTheScreen();
    await screen.findByRole('header', { name: 'Essential notices' });
    const before = app.fake.requests.length;
    fireEvent.press(screen.getByRole('switch', { name: 'Legends mode' }));
    expect(screen.getByRole('switch', { name: 'Legends mode' })).toBeChecked();
    expect(app.themeStore.read()).toBe('legends');
    expect(app.fake.requests).toHaveLength(before);
  });

  it('shows which channels the facility uses as pending DEC-062', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText(
        'Email, text and push notices. Check your inbox in the app for notices.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/DEC-062/)).toBeNull();
    await openSupportDetails(screen);
    expect(screen.getByText('Decisions: DEC-062, DEC-020')).toBeOnTheScreen();
  });

  it('saves only the changed preferences with an idempotency key and says "Preferences saved"', async () => {
    let saved = false;
    const after = prefs({ 'promotional:in_app': { enabled: false, stored: true } });
    const app = prefsApp({
      'GET /me/communication-preferences': () => fakeResponse(200, saved ? after : prefs()),
      'PATCH /me/communication-preferences': () => {
        saved = true;
        return fakeResponse(200, after);
      },
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    const save = await screen.findByRole('button', { name: 'Save preferences' });
    expect(save).toBeDisabled();
    fireEvent.press(screen.getByRole('switch', { name: 'In the app for promotional messages' }));
    expect(screen.getByRole('button', { name: 'Save preferences' })).not.toBeDisabled();
    fireEvent.press(screen.getByRole('button', { name: 'Save preferences' }));

    expect(await screen.findByLabelText('Preferences saved')).toBeOnTheScreen();
    const patch = app.fake.requests.find((r) => r.method === 'PATCH');
    expect(patch?.body).toEqual({
      preferences: [{ channel: 'in_app', category: 'promotional', enabled: false }],
    });
    expect(patch?.headers['idempotency-key']).toBe('key-00000001');
    await waitFor(() =>
      expect(
        screen.getByRole('switch', { name: 'In the app for promotional messages' }),
      ).not.toBeChecked(),
    );
  });

  it('a failed save keeps the choice, shows the code and retries under the same key', async () => {
    let calls = 0;
    const app = prefsApp({
      'PATCH /me/communication-preferences': () => {
        calls += 1;
        return apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' });
      },
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.press(
      await screen.findByRole('switch', { name: 'In the app for promotional messages' }),
    );
    fireEvent.press(screen.getByRole('button', { name: 'Save preferences' }));
    // The answer arrives after the press: wait for it before opening its support fold.
    await screen.findByRole('button', { name: 'Check again' });
    await openSupportDetails(screen);
    expect(await screen.findByText(/Error code: INTEGRATION_UNAVAILABLE/)).toBeOnTheScreen();
    expect(
      screen.getByRole('switch', { name: 'In the app for promotional messages' }),
    ).not.toBeChecked();
    // A 5xx may come after the change was stored: never "Something went wrong" (§4.9).
    expect(
      screen.getByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(calls).toBe(2));
    const keys = app.fake.requests
      .filter((r) => r.method === 'PATCH')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toEqual(['key-00000001', 'key-00000001']);
  });

  it('§4.9 IDEMPOTENCY_OUTCOME_UNAVAILABLE: a save that committed with its answer lost is "This may already have been done" with "Reload", never "Something went wrong"', async () => {
    const app = prefsApp({
      'PATCH /me/communication-preferences': () =>
        apiError(409, 'IDEMPOTENCY_OUTCOME_UNAVAILABLE', {
          nextAction: 'reload_current_state',
          correlationId: 'corr-prefs',
        }),
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.press(
      await screen.findByRole('switch', { name: 'In the app for promotional messages' }),
    );
    fireEvent.press(screen.getByRole('button', { name: 'Save preferences' }));
    expect(await screen.findByLabelText('This may already have been done')).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText('Error code: IDEMPOTENCY_OUTCOME_UNAVAILABLE')).toBeOnTheScreen();
    expect(screen.getByText('Reference: corr-prefs')).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    const reads = () =>
      app.fake.requests.filter(
        (r) => r.method === 'GET' && r.route === '/me/communication-preferences',
      ).length;
    const before = reads();
    fireEvent.press(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(app.fake.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1);
  });

  it('offline: switches and saving are disabled; nothing is queued', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByRole('switch', { name: 'In the app for promotional messages' }),
    ).not.toBeDisabled();
    act(() => app.sources.setReachable(false));
    expect(
      screen.getByRole('switch', { name: 'In the app for promotional messages' }),
    ).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save preferences' })).toBeDisabled();
    expect(screen.getByText('Changes need a connection and are not queued.')).toBeOnTheScreen();
  });

  it('push on this device: not set up in this build (DEC-061), essential notices stay in the inbox', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText(
        'Push notifications. You can carry on without them. Check your inbox in the app for notices.',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByLabelText('Push is not set up in this version')).toBeNull();
  });

  it('permission restriction: notifications denied by the phone are explained, with the way to its settings; in-app notices continue', async () => {
    const settings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    const app = prefsApp({}, true, { push: new FakePush('denied') });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText('Notifications are turned off for this app'),
    ).toBeOnTheScreen();
    expect(
      screen.getByText(/Essential notices always appear in the app's inbox/),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Open settings' }));
    expect(settings).toHaveBeenCalledTimes(1);
  });

  it('API errors on reading preferences show the code (NOT_FOUND shown as not available)', async () => {
    const app = prefsApp({
      'GET /me/communication-preferences': () =>
        apiError(404, 'NOT_FOUND', { nextAction: 'verify_reference' }),
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(await screen.findByLabelText('Not available')).toBeOnTheScreen();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
  });
});

describe('SCR-C-36 calendar feeds (SPK-COMMS-008)', () => {
  it('lists feeds with "Calendar feed active" and revokes with the expected revision', async () => {
    const app = prefsApp({
      'GET /me/calendar-feeds': ok({ feeds: [FEED] }),
      'POST /me/calendar-feeds/{id}/revoke': ok({
        ...FEED,
        revokedAt: '2026-10-24T12:00:00.000Z',
        revision: 4,
      }),
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText(
        'Family, Your activities and 1 other person. Not used yet., Calendar feed active',
      ),
    ).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Revoke Family' }));
    fireEvent.press(screen.getByRole('button', { name: 'Revoke now' }));
    expect(await screen.findByText(FEED_REVOKED_TEXT)).toBeOnTheScreen();
    const revoke = app.fake.requests.find((r) => r.route === '/me/calendar-feeds/{id}/revoke');
    expect(revoke?.body).toEqual({ expectedRevision: 3 });
    expect(revoke?.params.id).toBe(FEED.id);
  });

  it('stale version: a feed revoked on another device offers a Reload button that shows its current state', async () => {
    let revokedElsewhere = false;
    const app = prefsApp({
      'GET /me/calendar-feeds': () =>
        fakeResponse(200, {
          feeds: [revokedElsewhere ? { ...FEED, revokedAt: TEST_REVOKED_AT, revision: 4 } : FEED],
        }),
      'POST /me/calendar-feeds/{id}/revoke': () => {
        revokedElsewhere = true;
        return fakeResponse(409, {
          code: 'STALE_REVISION',
          message: 'The record changed.',
          correlationId: 'corr-feed',
          nextAction: 'reload_and_retry',
        });
      },
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Revoke Family' }));
    fireEvent.press(screen.getByRole('button', { name: 'Revoke now' }));
    const reload = await screen.findByRole('button', { name: 'Reload' });
    await openSupportDetails(screen);
    fireEvent.press(reload);
    expect(
      await screen.findByLabelText(
        'Family, Your activities and 1 other person. Not used yet., Feed link revoked',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByText(/Error code: STALE_REVISION/)).toBeNull();
  });

  it('creates a feed for the person and a child they may view, and shares the link shown once', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    const app = prefsApp({
      'POST /me/calendar-feeds': {
        status: 201,
        body: {
          ...FEED,
          token: 'feed-token-value-0123456789',
          path: '/v1/calendar-feeds/feed-token-value-0123456789.ics',
        },
      },
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByLabelText('Feed name (optional)'), 'Family');
    fireEvent.press(await screen.findByRole('checkbox', { name: 'Sam Morgan' }));
    fireEvent.press(screen.getByRole('button', { name: 'Create calendar feed' }));
    const created = await screen.findByTestId('feed-created');
    const post = app.fake.requests.find(
      (r) => r.route === '/me/calendar-feeds' && r.method === 'POST',
    );
    expect(post?.body).toEqual({ label: 'Family', subjectPersonIds: [CHILD] });
    fireEvent.press(within(created).getByRole('button', { name: 'Share calendar link' }));
    expect(share).toHaveBeenCalledWith({
      message: 'http://api.test/v1/calendar-feeds/feed-token-value-0123456789.ics',
    });
    share.mockRestore();
  });

  it('§4.14: a feed created but whose link was lost is shown as created, listed, then revoked and issued again under a new key', async () => {
    const share = jest.spyOn(Share, 'share').mockResolvedValue({ action: 'sharedAction' });
    let posts = 0;
    const app = prefsApp({
      'POST /me/calendar-feeds': () => {
        posts += 1;
        return posts <= 2
          ? apiError(409, 'IDEMPOTENCY_SECRET_WITHHELD', {
              nextAction: 'revoke_and_reissue',
              correlationId: 'corr-f',
              details: { resourceId: FEED.id },
            })
          : fakeResponse(201, {
              ...FEED,
              id: '0192f1a0-0000-7000-8000-00000000f102',
              token: 'feed-token-value-9876543210',
              path: '/v1/calendar-feeds/feed-token-value-9876543210.ics',
            });
      },
      'POST /me/calendar-feeds/{id}/revoke': ok({ ...FEED, revokedAt: TEST_REVOKED_AT }),
    });
    dropAnswers(app, 'POST', /\/me\/calendar-feeds$/);
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByLabelText('Feed name (optional)'), 'Family');
    fireEvent.press(screen.getByRole('button', { name: 'Create calendar feed' }));
    const checkAgain = await screen.findByRole('button', { name: 'Check again' });
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    const feedReads = () =>
      app.fake.requests.filter((r) => r.method === 'GET' && r.route === '/me/calendar-feeds')
        .length;
    const readsBefore = feedReads();
    fireEvent.press(checkAgain);
    const withheld = await screen.findByTestId('secret-withheld');
    expect(
      within(withheld).getByLabelText('Created, but the link cannot be shown again'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('button', { name: 'Create calendar feed' })).toBeDisabled();
    await waitFor(() => expect(feedReads()).toBeGreaterThan(readsBefore));
    fireEvent.press(within(withheld).getByRole('button', { name: 'Revoke and issue a new link' }));
    const created = await screen.findByTestId('feed-created');
    const revoke = app.fake.requests.find((r) => r.route === '/me/calendar-feeds/{id}/revoke');
    expect(revoke?.params.id).toBe(FEED.id);
    expect(revoke?.body).toEqual({ reason: WITHHELD_REVOKE_REASON });
    const keys = app.fake.requests
      .filter((r) => r.method === 'POST' && r.route === '/me/calendar-feeds')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    fireEvent.press(within(created).getByRole('button', { name: 'Share calendar link' }));
    expect(share).toHaveBeenCalledWith({
      message: 'http://api.test/v1/calendar-feeds/feed-token-value-9876543210.ics',
    });
    share.mockRestore();
  });

  it('§4.9 IDEMPOTENCY_OUTCOME_UNAVAILABLE: a same-key retry that finds the first attempt committed says the feed may already exist, lists the feeds again, and creates no second feed until "Start a new one"', async () => {
    let posts = 0;
    const app = prefsApp({
      'POST /me/calendar-feeds': () => {
        posts += 1;
        return posts === 2
          ? apiError(409, 'IDEMPOTENCY_OUTCOME_UNAVAILABLE', {
              nextAction: 'reload_current_state',
              correlationId: 'corr-fl',
            })
          : fakeResponse(201, {
              ...FEED,
              token: 'feed-token-value-9876543210',
              path: '/v1/calendar-feeds/feed-token-value-9876543210.ics',
            });
      },
    });
    dropAnswers(app, 'POST', /\/me\/calendar-feeds$/);
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.changeText(await screen.findByLabelText('Feed name (optional)'), 'Family');
    fireEvent.press(screen.getByRole('button', { name: 'Create calendar feed' }));
    const feedReads = () =>
      app.fake.requests.filter((r) => r.method === 'GET' && r.route === '/me/calendar-feeds')
        .length;
    const checkAgain = await screen.findByRole('button', { name: 'Check again' });
    const readsBefore = feedReads();
    fireEvent.press(checkAgain);
    const lost = await screen.findByTestId('secret-withheld');
    expect(within(lost).getByLabelText('This may already have been done')).toBeOnTheScreen();
    expect(within(lost).getByText(/may have created the calendar feed/)).toBeOnTheScreen();
    expect(screen.queryByLabelText('Something went wrong')).toBeNull();
    expect(screen.getByRole('button', { name: 'Create calendar feed' })).toBeDisabled();
    await waitFor(() => expect(feedReads()).toBeGreaterThan(readsBefore));
    const afterAnswer = feedReads();
    fireEvent.press(within(lost).getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(feedReads()).toBeGreaterThan(afterAnswer));
    expect(
      app.fake.requests.filter((r) => r.method === 'POST' && r.route === '/me/calendar-feeds'),
    ).toHaveLength(2);
    fireEvent.press(within(lost).getByRole('button', { name: 'Start a new one' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create calendar feed' })).toBeEnabled(),
    );
    fireEvent.press(screen.getByRole('button', { name: 'Create calendar feed' }));
    expect(await screen.findByTestId('feed-created')).toBeOnTheScreen();
    const keys = app.fake.requests
      .filter((r) => r.method === 'POST' && r.route === '/me/calendar-feeds')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toHaveLength(3);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  });

  it('builds the feed URL from the API origin', () => {
    expect(feedUrl('https://api.example/v1', '/v1/calendar-feeds/t.ics')).toBe(
      'https://api.example/v1/calendar-feeds/t.ics',
    );
    expect(feedUrl('/v1', '/v1/calendar-feeds/t.ics')).toBe('/v1/calendar-feeds/t.ics');
  });

  it('shows a revoked feed as "Feed link revoked" without a revoke action', async () => {
    const app = prefsApp({
      'GET /me/calendar-feeds': ok({ feeds: [{ ...FEED, revokedAt: '2026-10-22T10:00:00.000Z' }] }),
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText(
        'Family, Your activities and 1 other person. Not used yet., Feed link revoked',
      ),
    ).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Revoke Family' })).toBeNull();
  });
});

describe('SCR-C-36 push devices (SPK-UX-001 push registration, SPK-IAM-006; DEC-061, DEC-020)', () => {
  const DEVICE = '0192f1a0-0000-7000-8000-00000000f301';
  const OLD_DEVICE = '0192f1a0-0000-7000-8000-00000000f302';

  function device(overrides: Record<string, unknown> = {}) {
    return {
      id: DEVICE,
      personId: SELF,
      accountId: '0192f1a0-0000-7000-8000-0000000000aa',
      platform: 'ios',
      tokenHint: 'a1b2',
      appVersion: '0.1.0',
      status: 'active',
      registeredAt: '2026-10-01T10:00:00.000Z',
      lastSeenAt: '2026-10-23T10:00:00.000Z',
      revokedAt: null,
      revokedReason: null,
      revision: 2,
      ...overrides,
    };
  }

  it('this build has no push module: notifications wait on DEC-061 and are not offered', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByLabelText(
        'Push notifications. You can carry on without them. Check your inbox in the app for notices.',
      ),
    ).toBeOnTheScreen();
    await openSupportDetails(screen);
    expect(screen.getByText('Decision: DEC-061')).toBeOnTheScreen();
    expect(screen.queryByRole('button', { name: 'Turn on notifications' })).toBeNull();
    expect(
      app.fake.requests.some((r) => r.route === '/me/push-devices' && r.method === 'POST'),
    ).toBe(false);
  });

  it('lists the registered devices by token hint only, with their state; a stopped one has no action', async () => {
    const app = prefsApp({
      'GET /me/push-devices': ok({
        devices: [
          device({
            id: OLD_DEVICE,
            platform: 'android',
            tokenHint: 'zz99',
            status: 'revoked',
            revokedAt: '2026-10-10T10:00:00.000Z',
            revokedReason: 'reregistered',
          }),
          device(),
        ],
      }),
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    const active = await screen.findByTestId(`push-device-${DEVICE}`);
    expect(
      within(active).getByLabelText(
        /^iPhone or iPad ending a1b2, App version 0\.1\.0\. Registered .*\. Last seen .*, Receives push$/,
      ),
    ).toBeOnTheScreen();
    expect(
      within(active).getByRole('button', { name: 'Stop push to iPhone or iPad ending a1b2' }),
    ).toBeOnTheScreen();
    const stopped = screen.getByTestId(`push-device-${OLD_DEVICE}`);
    expect(within(stopped).getByLabelText('No longer receives push')).toBeOnTheScreen();
    expect(within(stopped).queryByRole('button')).toBeNull();
  });

  it('SPK-IAM-006: stops push to a device with a reason and its revision; the list then shows it stopped', async () => {
    let revoked = false;
    const app = prefsApp({
      'GET /me/push-devices': () =>
        fakeResponse(200, {
          devices: [
            revoked
              ? device({ status: 'revoked', revokedAt: '2026-10-24T12:00:00.000Z', revision: 3 })
              : device(),
          ],
        }),
      'POST /me/push-devices/{id}/revoke': () => {
        revoked = true;
        return fakeResponse(
          200,
          device({ status: 'revoked', revokedAt: '2026-10-24T12:00:00.000Z', revision: 3 }),
        );
      },
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    const row = await screen.findByTestId(`push-device-${DEVICE}`);
    fireEvent.press(
      within(row).getByRole('button', { name: 'Stop push to iPhone or iPad ending a1b2' }),
    );
    fireEvent.press(within(row).getByRole('button', { name: 'Stop push' }));
    expect(within(row).getByText(/Say why you are stopping push here/)).toBeOnTheScreen();
    fireEvent.changeText(within(row).getByLabelText('Reason'), 'Old phone');
    fireEvent.press(within(row).getByRole('button', { name: 'Stop push' }));
    await waitFor(() =>
      expect(
        within(screen.getByTestId(`push-device-${DEVICE}`)).getByLabelText(
          'No longer receives push',
        ),
      ).toBeOnTheScreen(),
    );
    const post = app.fake.requests.find((r) => r.route === '/me/push-devices/{id}/revoke');
    expect(post?.params.id).toBe(DEVICE);
    expect(post?.body).toEqual({ reason: 'Old phone', expectedRevision: 2 });
    expect(post?.headers['idempotency-key']).toBe('key-00000001');
  });

  it('a failed stop keeps the reason, shows the code and retries under the same key', async () => {
    let calls = 0;
    const app = prefsApp({
      'GET /me/push-devices': ok({ devices: [device()] }),
      'POST /me/push-devices/{id}/revoke': () => {
        calls += 1;
        return apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' });
      },
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    const row = await screen.findByTestId(`push-device-${DEVICE}`);
    fireEvent.press(
      within(row).getByRole('button', { name: 'Stop push to iPhone or iPad ending a1b2' }),
    );
    fireEvent.changeText(within(row).getByLabelText('Reason'), 'Old phone');
    fireEvent.press(within(row).getByRole('button', { name: 'Stop push' }));
    await openSupportDetails(within(row));
    expect(await within(row).findByText(/Error code: INTEGRATION_UNAVAILABLE/)).toBeOnTheScreen();
    expect(within(row).getByLabelText('Reason')).toHaveProp('value', 'Old phone');
    // A 5xx may come after the device was stopped: checked again under the same key (§4.9).
    expect(
      within(row).getByLabelText('No answer yet: this may already have been recorded'),
    ).toBeOnTheScreen();
    fireEvent.press(within(row).getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(calls).toBe(2));
    const keys = app.fake.requests
      .filter((r) => r.route === '/me/push-devices/{id}/revoke')
      .map((r) => r.headers['idempotency-key']);
    expect(keys).toEqual(['key-00000001', 'key-00000001']);
  });

  it('a device the API no longer has (NOT_FOUND) is "not available"', async () => {
    const app = prefsApp({
      'GET /me/push-devices': ok({ devices: [device()] }),
      'POST /me/push-devices/{id}/revoke': () =>
        apiError(404, 'NOT_FOUND', { nextAction: 'verify_reference' }),
    });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    const row = await screen.findByTestId(`push-device-${DEVICE}`);
    fireEvent.press(
      within(row).getByRole('button', { name: 'Stop push to iPhone or iPad ending a1b2' }),
    );
    fireEvent.changeText(within(row).getByLabelText('Reason'), 'Old phone');
    fireEvent.press(within(row).getByRole('button', { name: 'Stop push' }));
    expect(await within(row).findByLabelText('Device not available')).toBeOnTheScreen();
    expect(within(row).queryByText(/NOT_FOUND/)).toBeNull();
  });

  it('empty: no device receives push, and essential notices stay in the app', async () => {
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    // PA-11: this build cannot register for push, so an empty device list is not shown at all
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/me/push-devices')).toBe(true),
    );
    await screen.findByRole('header', { name: 'Notifications on this phone' });
    expect(screen.queryByRole('header', { name: 'Devices registered for push' })).toBeNull();
    expect(screen.queryByRole('header', { name: 'No devices registered' })).toBeNull();
  });

  it('ADR-010: in a browser it says notices come by email and the inbox, with nothing to turn on', async () => {
    const os = jest.replaceProperty(Platform, 'OS', 'web' as never);
    const app = prefsApp();
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    await screen.findByRole('header', { name: 'Notifications in a browser' });
    expect(screen.getByText(/^Notices come by email and in the inbox here\./)).toBeOnTheScreen();
    expect(screen.queryByText(/on this phone/)).toBeNull();
    os.restore();
  });

  it('PA-11: where notifications can be turned on, the empty device list says so', async () => {
    const app = prefsApp({}, true, { push: new FakePush('granted') });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(await screen.findByRole('header', { name: 'No devices registered' })).toBeOnTheScreen();
    expect(screen.getByRole('header', { name: 'Devices registered for push' })).toBeOnTheScreen();
  });

  it('SPK-UX-001: "Turn on notifications" registers this phone with platform, token and app version, and "Turn off on this phone" ends it', async () => {
    const app = prefsApp(
      {
        'POST /me/push-devices': { status: 201, body: device() },
        'POST /me/push-devices/{id}/revoke': {
          status: 200,
          body: device({ status: 'revoked', revokedAt: '2026-10-24T12:00:00.000Z', revision: 3 }),
        },
        'GET /me/push-devices': ok({ devices: [device()] }),
      },
      true,
      { push: new FakePush() },
    );
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    fireEvent.press(await screen.findByRole('button', { name: 'Turn on notifications' }));
    expect(await screen.findByLabelText('On for this phone')).toBeOnTheScreen();
    const post = app.fake.requests.find(
      (r) => r.route === '/me/push-devices' && r.method === 'POST',
    );
    expect(post?.body).toEqual({
      platform: 'ios',
      token: 'ExponentPushToken[test-a1b2]',
      appVersion: '0.1.0',
    });
    // One control for this phone: its row in the list has none of its own.
    const row = screen.getByTestId(`push-device-${DEVICE}`);
    expect(within(row).getByText(/\(this device\)/)).toBeOnTheScreen();
    expect(within(row).queryByRole('button', { name: /^Stop push/ })).toBeNull();
    fireEvent.press(screen.getByRole('button', { name: 'Turn off on this phone' }));
    expect(await screen.findByRole('button', { name: 'Turn on notifications' })).toBeOnTheScreen();
    const revoke = app.fake.requests.find((r) => r.route === '/me/push-devices/{id}/revoke');
    expect(revoke?.body).toEqual({ reason: 'Turned off in the app', expectedRevision: 2 });
  });

  it('SPK-UX-008: a phone that gives no token, and a turn-off that fails, are said in plain words', async () => {
    const push = new FakePush('granted');
    push.pushToken = null;
    const app = prefsApp(
      {
        'POST /me/push-devices': { status: 201, body: device() },
        'POST /me/push-devices/{id}/revoke': () =>
          apiError(503, 'INTEGRATION_UNAVAILABLE', { nextAction: 'retry_later' }),
      },
      true,
      { push, pushChoice: { on: true, accountId: TEST_SESSION.accountId } },
    );
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    expect(
      await screen.findByText('Your phone could not turn notifications on just now.'),
    ).toBeOnTheScreen();
    push.pushToken = 'ExponentPushToken[test-a1b2]';
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByLabelText('On for this phone')).toBeOnTheScreen();
    fireEvent.press(screen.getByRole('button', { name: 'Turn off on this phone' }));
    expect(await screen.findByText(/They could not be turned off just now/)).toBeOnTheScreen();
    expect(screen.getByLabelText('On for this phone')).toBeOnTheScreen();
  });

  it('offline: stopping push is disabled and nothing is queued', async () => {
    const app = prefsApp({ 'GET /me/push-devices': ok({ devices: [device()] }) });
    render(<PreferencesScreen />, { wrapper: app.wrapper });
    const row = await screen.findByTestId(`push-device-${DEVICE}`);
    act(() => app.sources.setReachable(false));
    expect(
      within(row).getByRole('button', { name: 'Stop push to iPhone or iPad ending a1b2' }),
    ).toBeDisabled();
  });
});
