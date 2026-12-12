/**
 * Handoff M 4c Notification settings (You › Notifications; SPK-COMMS-001, SPK-COMMS-007,
 * SPK-UX-009; ADR-008 visual system v2, **Proposed**): grouped by what parents care about, not by
 * channel.
 *
 * What the API can say today (`GET`/`PATCH /v1/me/communication-preferences`: one switch per
 * channel and category, `operational` or `promotional`; the in-app operational notice is locked
 * on):
 * - "Changes and cancellations · always on": locked, with a lock glyph and the reason in words,
 *   so no one misses a moved game (operational notices cannot be turned off).
 * - "New programs for your kids": the promotional category, on every channel the account has
 *   (push, email, text). The switch saves at once (optimistic, with Undo for 5 s that sends the
 *   previous choice; a failure puts it back and says it did not save, with Try again).
 *
 * With the organization's `notification_topics` capability on (SPK-COMMS-011 **Proposed**,
 * amendment PA-20, DEC-124; `GET`/`PATCH /v1/me/notification-settings`) the rest of the design
 * works as drawn. Game reminders, Coach asks who's going and Results and standings are switches;
 * "Whose updates" mutes everything about one child except changes; Quiet hours opens a sheet with
 * its switch and its two times, on the park's clock. Every choice saves at once, optimistic, with
 * Undo for 5 s; "New programs" is written through the same route (it stays the promotional
 * category, one fact). The API decides who can be muted (`participants`) and what the topics
 * cover; the app only shows it.
 *
 * With the capability off (the default) those parts keep the first pass's **Proposed** state
 * (disabled, the purple "Proposed" tag; nothing is faked) and "New programs" is written as
 * before. Channel choices for operational notices, calendar feeds and devices stay in
 * "Notifications and calendar" (`/preferences`); which channels exist is DEC-020 and DEC-062.
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useRef, useState, type ReactNode } from 'react';
import { Pressable, Switch, View } from 'react-native';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { useHousehold } from '../../features/home/household';
import { useApi, useConnectivity } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { useOptimisticWrite } from '../../ui/optimistic';
import { personColorOf } from '../../ui/person-colors';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Sheet } from '../../ui/Sheet';
import { StatusBadge } from '../../ui/StatusBadge';
import { SwitchRow } from '../../ui/SwitchRow';
import { Text } from '../../ui/Text';
import {
  fonts,
  layout,
  makeStyles,
  MIN_TOUCH_SIZE,
  radius,
  spacing,
  type,
  useTheme,
} from '../../ui/theme';

type Preferences = Schema<'CommunicationPreferences'>;
type Channel = Schema<'DeliveryChannel'>;
type NoticeSettings = Schema<'NotificationSettings'>;
type SwitchableTopic = Schema<'SwitchableNotificationTopic'>;
type QuietHours = Schema<'NotificationQuietHours'>;

const KEY = ['api', '/me/communication-preferences'] as const;
const SETTINGS_KEY = ['api', '/me/notification-settings'] as const;

export const NOTIFICATION_TOPICS_CAPABILITY = 'notification_topics' as const;

/** The switches of the design, in its order, with its words. */
const TOPIC_ROWS: readonly { topic: SwitchableTopic; label: string; detail: string }[] = [
  { topic: 'reminders', label: 'Game reminders', detail: 'The evening before and 1 h before' },
  {
    topic: 'coach_requests',
    label: "Coach asks who's going",
    detail: 'Answer from the notification',
  },
  { topic: 'results', label: 'Results and standings', detail: 'After each game' },
  { topic: 'new_programs', label: 'New programs for your kids', detail: 'Max 2 a month' },
];

const MINUTES_IN_DAY = 24 * 60;
const QUIET_STEP_MINUTES = 30;

function minuteOf(time: string): number {
  const [hour, minute] = time.split(':').map(Number);
  return (hour ?? 0) * 60 + (minute ?? 0);
}

/** A quiet-hours time moved by `delta` minutes, around midnight, as 'HH:MM'. */
export function shiftTime(time: string, delta: number): string {
  const minute = (((minuteOf(time) + delta) % MINUTES_IN_DAY) + MINUTES_IN_DAY) % MINUTES_IN_DAY;
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${pad(Math.floor(minute / 60))}:${pad(minute % 60)}`;
}

/** 'HH:MM' on the park's clock as a parent reads it: "9 PM", "7:30 AM". */
export function clockWords(time: string): string {
  const total = minuteOf(time);
  const hour = Math.floor(total / 60);
  const minute = total % 60;
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  const suffix = hour < 12 ? 'AM' : 'PM';
  return minute === 0
    ? `${hour12} ${suffix}`
    : `${hour12}:${minute.toString().padStart(2, '0')} ${suffix}`;
}

export function quietHoursWords(quiet: Pick<QuietHours, 'start' | 'end'>): string {
  return `${clockWords(quiet.start)} – ${clockWords(quiet.end)}`;
}

/** Whether promotional messages reach the person on any channel they can be switched on. */
export function promotionalOn(prefs: Preferences): boolean {
  return prefs.preferences.some((p) => p.category === 'promotional' && p.enabled);
}

/** The promotional channels the person can switch (not locked). */
export function promotionalChannels(prefs: Preferences): Channel[] {
  return prefs.preferences
    .filter((p) => p.category === 'promotional' && !p.locked)
    .map((p) => p.channel);
}

function Row({
  title,
  detail,
  trailing,
  first,
  testID,
}: {
  title: string;
  detail?: string;
  trailing: ReactNode;
  first?: boolean;
  testID?: string;
}) {
  const styles = useStyles();
  return (
    <View style={[styles.row, first ? null : styles.divider]} testID={testID}>
      <View style={styles.flex}>
        <Text style={styles.title}>{title}</Text>
        {detail ? (
          <Text variant="footnote" tone="muted">
            {detail}
          </Text>
        ) : null}
      </View>
      {trailing}
    </View>
  );
}

/** A switch of the design the API cannot back yet: shown on, disabled, tagged "Proposed". */
function ProposedSwitch({ label }: { label: string }) {
  const styles = useStyles();
  const { colors } = useTheme();
  return (
    <View style={styles.proposed}>
      <StatusBadge tone="pending" label="Proposed" />
      <Switch
        value
        disabled
        accessibilityLabel={`${label}, proposed: not available yet`}
        accessibilityState={{ disabled: true, checked: true }}
        trackColor={{ true: colors.control, false: colors.control }}
        thumbColor={colors.background}
      />
    </View>
  );
}

function Settings({ prefs }: { prefs: Preferences }) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const api = useApi();
  const queryClient = useQueryClient();
  const offline = useConnectivity().reachable === false;
  const run = useOptimisticWrite();
  const { people } = useHousehold();
  const children = people.filter((p) => !p.self);
  const [programs, setPrograms] = useState<boolean | null>(null);
  const [quiet, setQuiet] = useState(false);
  const shown = programs ?? promotionalOn(prefs);
  const channels = promotionalChannels(prefs);

  const send = (enabled: boolean) =>
    api.patch('/me/communication-preferences', {
      body: {
        preferences: channels.map((channel) => ({
          channel,
          category: 'promotional' as const,
          enabled,
        })),
      },
      intent: api.newIntent(),
    });

  const togglePrograms = (next: boolean) => {
    const previous = shown;
    run({
      apply: () => setPrograms(next),
      revert: () => setPrograms(previous),
      commit: () => send(next),
      undo: () => send(previous),
      success: next ? 'New programs: on.' : 'New programs: off.',
      failure: "That setting didn't save.",
      onSettled: () => void queryClient.invalidateQueries({ queryKey: KEY }),
    });
  };

  return (
    <View testID="notification-settings">
      <View style={styles.card}>
        <Row
          first
          title="Changes and cancellations"
          detail="Field, time, weather · always on"
          trailing={
            <View
              accessible
              accessibilityLabel="Always on: changes and cancellations cannot be turned off"
              style={styles.lock}
            >
              <Icon name="lock" size={20} color={theme.colors.textMuted} />
            </View>
          }
          testID="notify-changes"
        />
        <Row
          title="Game reminders"
          detail="The evening before and 1 h before"
          trailing={<ProposedSwitch label="Game reminders" />}
        />
        <Row
          title="Coach asks who's going"
          detail="Answer from the notification"
          trailing={<ProposedSwitch label="Coach asks who's going" />}
        />
        <Row
          title="Results and standings"
          detail="After each game"
          trailing={<ProposedSwitch label="Results and standings" />}
        />
        <View style={styles.divider}>
          <SwitchRow
            label="New programs for your kids"
            description="Max 2 a month"
            value={shown}
            onChange={togglePrograms}
            disabled={offline || channels.length === 0}
            testID="notify-programs"
          />
        </View>
      </View>

      {children.length > 0 ? (
        <>
          <Text style={styles.heading} accessibilityRole="header">
            Whose updates
          </Text>
          <View style={styles.card}>
            {children.map((child, index) => (
              <View
                key={child.id}
                style={[styles.row, index === 0 ? null : styles.divider]}
                testID={`notify-person-${child.id}`}
              >
                <Avatar
                  name={child.givenName}
                  id={child.id}
                  personColor={personColorOf(theme, child.slot)}
                  size={36}
                  decorative
                />
                <Text style={[styles.title, styles.flex]}>{child.givenName}</Text>
                <ProposedSwitch label={`Updates for ${child.givenName}`} />
              </View>
            ))}
          </View>
          <Text variant="footnote" tone="muted" style={styles.note}>
            Turning off a child would mute everything for them except changes.
          </Text>
        </>
      ) : null}

      <Pressable
        onPress={() => setQuiet(true)}
        accessibilityRole="button"
        accessibilityLabel="Quiet hours, 9 PM to 7 AM, proposed"
        style={[styles.card, styles.quiet]}
        testID="notify-quiet"
      >
        <Icon name="bedtime" size={22} color={theme.colors.pending} />
        <View style={styles.flex}>
          <Text style={styles.title}>Quiet hours</Text>
          <Text variant="footnote" tone="muted">
            9 PM – 7 AM · changes still come through
          </Text>
        </View>
        <StatusBadge tone="pending" label="Proposed" />
        <Icon name="chevron_right" size={22} color={theme.colors.primary} />
      </Pressable>

      <Pressable
        onPress={() => router.push('/preferences')}
        accessibilityRole="link"
        accessibilityLabel="Channels, calendar feeds and devices"
        style={styles.more}
      >
        <Text style={styles.moreText}>Channels, calendar feeds and devices</Text>
      </Pressable>

      <Sheet open={quiet} onClose={() => setQuiet(false)} title="Quiet hours">
        <View style={styles.sheet} testID="notify-quiet-proposed">
          <StatusBadge tone="pending" label="Proposed" />
          <Text variant="body">
            Holding reminders and news until 7 AM is coming. Changes and cancellations would still
            come through at any hour.
          </Text>
        </View>
      </Sheet>
    </View>
  );
}

/** What the person sees before the server has answered a change: their own latest choices. */
interface Shown {
  topics: Partial<Record<SwitchableTopic, boolean>>;
  muted: Record<string, boolean>;
  quiet: Pick<QuietHours, 'enabled' | 'start' | 'end'> | null;
}

/** The settings backed by the API (capability `notification_topics` on). */
function LiveSettings({ settings }: { settings: NoticeSettings }) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const api = useApi();
  const queryClient = useQueryClient();
  const offline = useConnectivity().reachable === false;
  const run = useOptimisticWrite();
  const { people } = useHousehold();
  const [shown, setShown] = useState<Shown>({ topics: {}, muted: {}, quiet: null });
  const [quietOpen, setQuietOpen] = useState(false);
  const quietRow = useRef<View>(null);

  const patch = (body: {
    topics?: { topic: SwitchableTopic; enabled: boolean }[];
    participants?: { personId: string; muted: boolean }[];
    quietHours?: { enabled: boolean; start?: string; end?: string };
  }) => api.patch('/me/notification-settings', { body, intent: api.newIntent() });
  const settled = () => {
    void queryClient.invalidateQueries({ queryKey: SETTINGS_KEY });
    void queryClient.invalidateQueries({ queryKey: KEY });
  };

  const topicOn = (topic: SwitchableTopic): boolean =>
    shown.topics[topic] ?? settings.topics.find((t) => t.topic === topic)?.enabled ?? true;
  const toggleTopic = (topic: SwitchableTopic, label: string, next: boolean) => {
    const previous = topicOn(topic);
    const set = (value: boolean) =>
      setShown((current) => ({ ...current, topics: { ...current.topics, [topic]: value } }));
    run({
      apply: () => set(next),
      revert: () => set(previous),
      commit: () => patch({ topics: [{ topic, enabled: next }] }),
      undo: () => patch({ topics: [{ topic, enabled: previous }] }),
      success: `${label}: ${next ? 'on' : 'off'}.`,
      failure: "That setting didn't save.",
      onSettled: settled,
    });
  };

  // Who can be muted is the API's answer; the household only gives them a name and a colour.
  const participants = settings.participants.map((participant) => ({
    ...participant,
    person: people.find((p) => p.id === participant.personId),
  }));
  const mutedNow = (personId: string, stored: boolean): boolean => shown.muted[personId] ?? stored;
  const toggleUpdates = (personId: string, name: string, stored: boolean, on: boolean) => {
    const previous = mutedNow(personId, stored);
    const set = (muted: boolean) =>
      setShown((current) => ({ ...current, muted: { ...current.muted, [personId]: muted } }));
    run({
      apply: () => set(!on),
      revert: () => set(previous),
      commit: () => patch({ participants: [{ personId, muted: !on }] }),
      undo: () => patch({ participants: [{ personId, muted: previous }] }),
      success: on
        ? `Updates for ${name}: on.`
        : `Updates for ${name}: off. Changes still come through.`,
      failure: "That setting didn't save.",
      onSettled: settled,
    });
  };

  const quiet = shown.quiet ?? settings.quietHours;
  const saveQuiet = (next: Pick<QuietHours, 'enabled' | 'start' | 'end'>, success: string) => {
    const previous = { enabled: quiet.enabled, start: quiet.start, end: quiet.end };
    const set = (value: Pick<QuietHours, 'enabled' | 'start' | 'end'>) =>
      setShown((current) => ({ ...current, quiet: value }));
    run({
      apply: () => set(next),
      revert: () => set(previous),
      commit: () => patch({ quietHours: next }),
      undo: () => patch({ quietHours: previous }),
      success,
      failure: "Quiet hours didn't save.",
      onSettled: settled,
    });
  };
  const moveQuiet = (edge: 'start' | 'end', delta: number) => {
    const moved = { ...quiet, [edge]: shiftTime(quiet[edge], delta) };
    // A window needs two different times: a step onto the other end is not offered.
    if (moved.start === moved.end) return;
    saveQuiet(
      { enabled: quiet.enabled, start: moved.start, end: moved.end },
      `Quiet hours: ${quietHoursWords(moved)}.`,
    );
  };

  return (
    <View testID="notification-settings">
      <View style={styles.card}>
        <Row
          first
          title="Changes and cancellations"
          detail="Field, time, weather · always on"
          trailing={
            <View
              accessible
              accessibilityLabel="Always on: changes and cancellations cannot be turned off"
              style={styles.lock}
            >
              <Icon name="lock" size={20} color={theme.colors.textMuted} />
            </View>
          }
          testID="notify-changes"
        />
        {TOPIC_ROWS.map((row) => (
          <View key={row.topic} style={styles.divider}>
            <SwitchRow
              label={row.label}
              description={row.detail}
              value={topicOn(row.topic)}
              onChange={(next) => toggleTopic(row.topic, row.label, next)}
              disabled={offline}
              testID={`notify-topic-${row.topic}`}
            />
          </View>
        ))}
      </View>

      {participants.length > 0 ? (
        <>
          <Text style={styles.heading} accessibilityRole="header">
            Whose updates
          </Text>
          <View style={styles.card}>
            {participants.map((participant, index) => {
              const name = participant.person?.givenName ?? 'Someone in your family';
              const muted = mutedNow(participant.personId, participant.muted);
              return (
                <View
                  key={participant.personId}
                  style={[styles.row, index === 0 ? null : styles.divider]}
                  testID={`notify-person-${participant.personId}`}
                >
                  <Avatar
                    name={name}
                    id={participant.personId}
                    personColor={personColorOf(theme, participant.person?.slot ?? index)}
                    size={36}
                    decorative
                  />
                  <SwitchRow
                    label={name}
                    accessibilityLabel={`Updates for ${name}`}
                    description={muted ? 'Changes only' : undefined}
                    value={!muted}
                    onChange={(on) =>
                      toggleUpdates(participant.personId, name, participant.muted, on)
                    }
                    // Un-muting is always possible; muting needs the API's say (`canMute`).
                    disabled={offline || (!muted && !participant.canMute)}
                    style={styles.flex}
                    testID={`notify-person-switch-${participant.personId}`}
                  />
                </View>
              );
            })}
          </View>
          <Text variant="footnote" tone="muted" style={styles.note}>
            Turning off a child mutes everything for them except changes and cancellations.
          </Text>
        </>
      ) : null}

      <Pressable
        ref={quietRow}
        onPress={() => setQuietOpen(true)}
        accessibilityRole="button"
        accessibilityLabel={`Quiet hours, ${quiet.enabled ? 'on' : 'off'}, ${clockWords(quiet.start)} to ${clockWords(quiet.end)}`}
        style={[styles.card, styles.quiet]}
        testID="notify-quiet"
      >
        <Icon name="bedtime" size={22} color={theme.colors.primary} />
        <View style={styles.flex}>
          <Text style={styles.title}>Quiet hours</Text>
          <Text variant="footnote" tone="muted">
            {quiet.enabled
              ? `${quietHoursWords(quiet)} · changes still come through`
              : `Off · ${quietHoursWords(quiet)} when on`}
          </Text>
        </View>
        <Icon name="chevron_right" size={22} color={theme.colors.primary} />
      </Pressable>

      <Pressable
        onPress={() => router.push('/preferences')}
        accessibilityRole="link"
        accessibilityLabel="Channels, calendar feeds and devices"
        style={styles.more}
      >
        <Text style={styles.moreText}>Channels, calendar feeds and devices</Text>
      </Pressable>

      <Sheet
        open={quietOpen}
        onClose={() => setQuietOpen(false)}
        title="Quiet hours"
        returnFocusTo={quietRow}
      >
        <View style={styles.sheet} testID="notify-quiet-sheet">
          <SwitchRow
            label="Hold reminders and news"
            description="Changes and cancellations still come through at any hour."
            value={quiet.enabled}
            onChange={(enabled) =>
              saveQuiet(
                { enabled, start: quiet.start, end: quiet.end },
                enabled ? `Quiet hours: on, ${quietHoursWords(quiet)}.` : 'Quiet hours: off.',
              )
            }
            disabled={offline}
            testID="notify-quiet-switch"
          />
          {(['start', 'end'] as const).map((edge) => {
            const label = edge === 'start' ? 'From' : 'Until';
            return (
              <View key={edge} style={styles.stepper} testID={`notify-quiet-${edge}`}>
                <View style={styles.flex}>
                  <Text variant="footnote" tone="muted">
                    {label}
                  </Text>
                  <Text style={styles.title}>{clockWords(quiet[edge])}</Text>
                </View>
                <Button
                  label="Earlier"
                  accessibilityLabel={`${label}: 30 minutes earlier`}
                  variant="secondary"
                  onPress={() => moveQuiet(edge, -QUIET_STEP_MINUTES)}
                  disabled={offline}
                />
                <Button
                  label="Later"
                  accessibilityLabel={`${label}: 30 minutes later`}
                  variant="secondary"
                  onPress={() => moveQuiet(edge, QUIET_STEP_MINUTES)}
                  disabled={offline}
                />
              </View>
            );
          })}
          <Text variant="footnote" tone="muted">
            {`On the park's clock${settings.quietHours.timezone ? ` (${settings.quietHours.timezone.replace(/_/g, ' ')})` : ''}. Held notices arrive when quiet hours end; they are in your Inbox right away.`}
          </Text>
        </View>
      </Sheet>
    </View>
  );
}

function LiveRoute() {
  const settings = useApiQuery({ path: '/me/notification-settings' });
  return (
    <QueryBoundary
      query={settings}
      label="your notification settings"
      empty={{ title: 'Not available', description: '' }}
    >
      {(data) => <LiveSettings settings={data} />}
    </QueryBoundary>
  );
}

function FirstPassRoute() {
  const prefs = useApiQuery({ path: '/me/communication-preferences' });
  return (
    <QueryBoundary
      query={prefs}
      label="your notification settings"
      empty={{ title: 'Not available', description: '' }}
    >
      {(data) => <Settings prefs={data} />}
    </QueryBoundary>
  );
}

export function NotificationSettingsScreen() {
  // The organization's switch, from GET /v1/me/permissions; the client never decides it. Until
  // that read answers, and while the switch is off, the first pass's screen stands.
  const live = usePermissions().isCapabilityEnabled(NOTIFICATION_TOPICS_CAPABILITY) === true;
  return (
    <Screen>
      <RequireSession what="your notification settings">
        {live ? <LiveRoute /> : <FirstPassRoute />}
      </RequireSession>
    </Screen>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  flex: { flex: 1, gap: 2 },
  card: {
    marginHorizontal: layout.gutter,
    marginTop: spacing.md,
    paddingHorizontal: spacing.lg,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 56,
    paddingVertical: spacing.md,
  },
  divider: { borderTopWidth: 1, borderTopColor: colors.divider },
  title: { ...fonts.semibold, fontSize: 16, lineHeight: 21, color: colors.text },
  lock: { minWidth: MIN_TOUCH_SIZE, alignItems: 'center' },
  proposed: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  heading: {
    ...type.title3,
    ...fonts.semibold,
    color: colors.text,
    paddingHorizontal: layout.gutter,
    marginTop: spacing.xl,
  },
  note: { paddingHorizontal: layout.gutter, paddingTop: spacing.sm },
  quiet: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 64,
    paddingVertical: spacing.md,
    marginTop: spacing.lg,
  },
  more: {
    minHeight: MIN_TOUCH_SIZE,
    justifyContent: 'center',
    paddingHorizontal: layout.gutter,
    marginTop: spacing.md,
  },
  moreText: { ...fonts.semibold, fontSize: 15, color: colors.primary },
  sheet: { gap: spacing.md },
  stepper: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: MIN_TOUCH_SIZE,
  },
}));
