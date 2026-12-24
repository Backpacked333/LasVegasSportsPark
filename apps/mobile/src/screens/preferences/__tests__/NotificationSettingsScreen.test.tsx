/**
 * Handoff M 4c Notification settings (SPK-COMMS-001, SPK-COMMS-007): changes locked on, "New
 * programs" saving at once with Undo, and, while the organization has not turned notice topics on
 * (the default), the rest shown as proposed. With the capability `notification_topics` on
 * (SPK-COMMS-011 Proposed, PA-20, DEC-124): topics, a mute per child and quiet hours, each saving
 * at once with Undo.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { CHILD, me, names, ok } from '../../../features/today/__tests__/fixtures';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import {
  clockWords,
  NotificationSettingsScreen,
  quietHoursWords,
  shiftTime,
} from '../NotificationSettingsScreen';

const pref = (channel: string, category: string, enabled: boolean, locked = false) => ({
  channel,
  category,
  enabled,
  stored: true,
  locked,
  updatedAt: null,
});

const PREFS = {
  personId: '0192f1a0-0000-7000-8000-00000000a001',
  preferences: [
    pref('in_app', 'operational', true, true),
    pref('push', 'operational', true),
    pref('push', 'promotional', true),
    pref('email', 'promotional', true),
  ],
};

function renderSettings(patch = ok(PREFS)) {
  const app = createTestApp({
    toasts: true,
    routes: {
      'GET /me': ok(me([{ subjectPersonId: CHILD, permissions: ['view'] }])),
      'GET /person-names': names({ [CHILD]: 'Maya' }),
      'GET /me/communication-preferences': ok(PREFS),
      'PATCH /me/communication-preferences': patch,
    },
  });
  render(<NotificationSettingsScreen />, { wrapper: app.wrapper });
  return app;
}

describe('handoff M 4c Notification settings (capability off: the first pass stands)', () => {
  it('changes and cancellations are locked on, said in words', async () => {
    renderSettings();
    expect(
      await screen.findByLabelText('Always on: changes and cancellations cannot be turned off'),
    ).toBeOnTheScreen();
  });

  it('"New programs" saves at once for every promotional channel, with Undo that sends the previous choice', async () => {
    const app = renderSettings();
    const toggle = await screen.findByRole('switch', { name: 'New programs for your kids' });
    expect(toggle).toBeChecked();
    fireEvent.press(toggle);
    expect(screen.getByRole('switch', { name: 'New programs for your kids' })).not.toBeChecked();
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.method === 'PATCH')).toHaveLength(1),
    );
    expect(app.fake.requests.find((r) => r.method === 'PATCH')?.body).toEqual({
      preferences: [
        { channel: 'push', category: 'promotional', enabled: false },
        { channel: 'email', category: 'promotional', enabled: false },
      ],
    });
    const toast = await screen.findByTestId('toast');
    fireEvent.press(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() =>
      expect(app.fake.requests.filter((r) => r.method === 'PATCH')).toHaveLength(2),
    );
    expect(app.fake.requests.filter((r) => r.method === 'PATCH')[1]?.body).toEqual({
      preferences: [
        { channel: 'push', category: 'promotional', enabled: true },
        { channel: 'email', category: 'promotional', enabled: true },
      ],
    });
  });

  it('a change that does not save is put back, with Try again', async () => {
    renderSettings({ status: 500, body: { error: { code: 'INTERNAL_ERROR' } } });
    fireEvent.press(await screen.findByRole('switch', { name: 'New programs for your kids' }));
    await waitFor(() =>
      expect(screen.getByTestId('toast')).toHaveTextContent(/That setting didn't save\.Try again$/),
    );
    expect(screen.getByRole('switch', { name: 'New programs for your kids' })).toBeChecked();
  });

  it('SPK-UX-011: with notification topics off, only what works is shown: no reminder, per-child or quiet-hours control', async () => {
    renderSettings();
    expect(
      await screen.findByRole('switch', { name: 'New programs for your kids' }),
    ).toBeOnTheScreen();
    expect(screen.getByTestId('notify-changes')).toBeOnTheScreen();
    expect(screen.getAllByRole('switch')).toHaveLength(1);
    for (const words of [
      'Game reminders',
      'Results and standings',
      'Whose updates',
      'Quiet hours',
    ]) {
      expect(screen.queryByText(words)).toBeNull();
    }
    expect(screen.queryByText(/proposed/i)).toBeNull();
    expect(
      screen.getByRole('link', { name: 'Channels, calendar feeds and devices' }),
    ).toBeOnTheScreen();
  });
});

const OTHER = '0192f1a0-0000-7000-8000-00000000a009';
const topic = (name: string, enabled: boolean, locked = false) => ({
  topic: name,
  enabled,
  locked,
  kinds: [],
  updatedAt: null,
});
const SETTINGS = {
  personId: '0192f1a0-0000-7000-8000-00000000a001',
  topics: [
    topic('changes', true, true),
    topic('reminders', true),
    topic('coach_requests', true),
    topic('results', false),
    topic('new_programs', true),
  ],
  participants: [
    { personId: CHILD, muted: false, canMute: true, updatedAt: null },
    // muted earlier; the account no longer receives messages for them: only un-muting is left
    { personId: OTHER, muted: true, canMute: false, updatedAt: null },
  ],
  quietHours: {
    enabled: false,
    start: '21:00',
    end: '07:00',
    facilityId: null,
    timezone: null,
    stored: false,
    updatedAt: null,
  },
};

function renderLive(patch = ok(SETTINGS)) {
  const app = createTestApp({
    toasts: true,
    routes: {
      'GET /me/permissions': mePermissions({ enabled: ['notification_topics'] }),
      'GET /me': ok(
        me([
          { subjectPersonId: CHILD, permissions: ['view', 'receive_messages'] },
          { subjectPersonId: OTHER, permissions: ['view'] },
        ]),
      ),
      'GET /person-names': names({ [CHILD]: 'Maya', [OTHER]: 'Leo' }),
      'GET /me/notification-settings': ok(SETTINGS),
      'PATCH /me/notification-settings': patch,
    },
  });
  render(<NotificationSettingsScreen />, { wrapper: app.wrapper });
  const patches = () => app.fake.requests.filter((r) => r.method === 'PATCH').map((r) => r.body);
  return { app, patches };
}

describe('handoff M 4c Notification settings with notice topics on (SPK-COMMS-011, PA-20)', () => {
  it('SPK-COMMS-011: changes stay locked on; each topic is a switch showing what the API stored, and nothing is marked proposed', async () => {
    renderLive();
    expect(
      await screen.findByLabelText('Always on: changes and cancellations cannot be turned off'),
    ).toBeOnTheScreen();
    expect(screen.getByRole('switch', { name: 'Game reminders' })).toBeChecked();
    expect(screen.getByRole('switch', { name: "Coach asks who's going" })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Results and standings' })).not.toBeChecked();
    expect(screen.getByRole('switch', { name: 'New programs for your kids' })).toBeChecked();
    expect(screen.queryByText('Proposed')).toBeNull();
  });

  it('SPK-COMMS-011: a topic saves at once, and Undo sends the previous choice', async () => {
    const { patches } = renderLive();
    fireEvent.press(await screen.findByRole('switch', { name: 'Game reminders' }));
    expect(screen.getByRole('switch', { name: 'Game reminders' })).not.toBeChecked();
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({ topics: [{ topic: 'reminders', enabled: false }] });
    const toast = await screen.findByTestId('toast');
    expect(toast).toHaveTextContent(/Game reminders: off\./);
    fireEvent.press(within(toast).getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toEqual({ topics: [{ topic: 'reminders', enabled: true }] });
    expect(screen.getByRole('switch', { name: 'Game reminders' })).toBeChecked();
  });

  it('SPK-COMMS-011: "New programs" is written through the same route (one fact with the promotional category)', async () => {
    const { patches } = renderLive();
    fireEvent.press(await screen.findByRole('switch', { name: 'New programs for your kids' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({ topics: [{ topic: 'new_programs', enabled: false }] });
  });

  it('SPK-COMMS-011: turning off a child mutes them, said as "changes still come through"; who can be muted is the API\'s answer', async () => {
    const { patches } = renderLive();
    const maya = await screen.findByRole('switch', { name: 'Updates for Maya' });
    expect(maya).toBeChecked();
    fireEvent.press(maya);
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({ participants: [{ personId: CHILD, muted: true }] });
    expect(await screen.findByTestId('toast')).toHaveTextContent(
      /Updates for Maya: off\. Changes still come through\./,
    );
    expect(screen.getByRole('switch', { name: 'Updates for Maya' })).not.toBeChecked();
    // a mute that outlived the authority can only be undone
    const leo = screen.getByRole('switch', { name: 'Updates for Leo' });
    expect(leo).not.toBeChecked();
    expect(leo).toBeEnabled();
    fireEvent.press(leo);
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toEqual({ participants: [{ personId: OTHER, muted: false }] });
  });

  it("SPK-COMMS-011: quiet hours open a sheet; the switch and each time save at once on the park's clock", async () => {
    const { patches } = renderLive();
    fireEvent.press(await screen.findByRole('button', { name: 'Quiet hours, off, 9 PM to 7 AM' }));
    const sheet = await screen.findByTestId('notify-quiet-sheet');
    fireEvent.press(within(sheet).getByRole('switch', { name: 'Hold reminders and news' }));
    await waitFor(() => expect(patches()).toHaveLength(1));
    expect(patches()[0]).toEqual({ quietHours: { enabled: true, start: '21:00', end: '07:00' } });
    fireEvent.press(within(sheet).getByRole('button', { name: 'From: 30 minutes later' }));
    await waitFor(() => expect(patches()).toHaveLength(2));
    expect(patches()[1]).toEqual({ quietHours: { enabled: true, start: '21:30', end: '07:00' } });
    expect(within(sheet).getByTestId('notify-quiet-start')).toHaveTextContent(/9:30 PM/);
    expect(
      screen.getByRole('button', { name: 'Quiet hours, on, 9:30 PM to 7 AM' }),
    ).toBeOnTheScreen();
  });

  it('a change that does not save is put back, with Try again', async () => {
    renderLive({ status: 500, body: { error: { code: 'INTERNAL_ERROR' } } });
    fireEvent.press(await screen.findByRole('switch', { name: 'Game reminders' }));
    await waitFor(() =>
      expect(screen.getByTestId('toast')).toHaveTextContent(/That setting didn't save\.Try again$/),
    );
    expect(screen.getByRole('switch', { name: 'Game reminders' })).toBeChecked();
  });

  it('quiet-hours words: the park clock as a parent reads it, steps around midnight', () => {
    expect(clockWords('21:00')).toBe('9 PM');
    expect(clockWords('00:30')).toBe('12:30 AM');
    expect(clockWords('12:00')).toBe('12 PM');
    expect(quietHoursWords({ start: '21:00', end: '07:00' })).toBe('9 PM – 7 AM');
    expect(shiftTime('23:30', 30)).toBe('00:00');
    expect(shiftTime('00:00', -30)).toBe('23:30');
  });
});
