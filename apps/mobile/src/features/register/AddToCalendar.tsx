/**
 * "Add to calendar" on Register · Done (redesign handoff M 1g; INTERACTIONS "1e–1g" row 8;
 * SPK-COMMS-008, SPK-IAM-006). No calendar module is installed, so the sessions reach the device
 * calendar through what the API already has: a private calendar feed
 * (`POST /v1/me/calendar-feeds`) opened in the device's calendar app by its link. The calendar
 * then follows the schedule, changes included, instead of holding a copy that goes stale.
 *
 * - The feed covers the person and everyone they may view (the API re-checks `view` on each
 *   fetch), so one feed serves the family and a later registration needs no second one.
 * - A feed that is already active and covers the registered people is not created again (its link
 *   is shown only once, §4.14): the sheet says the calendar that follows it picks these sessions
 *   up, and points to where feeds are managed.
 * - The link is opened with the calendar scheme (`webcal:`), and with its `https:` form when the
 *   device has nothing for that scheme (the browser then offers the events). When neither opens,
 *   the link can still be shared from the sheet. It is kept in memory only, never stored or logged.
 * - A lost answer to creating is handled as on the feeds screen (`SecretWithheld`): never a second
 *   feed beside one nobody has the link for.
 */
import type { Schema } from '@sportspark/api-client';
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { Linking, View } from 'react-native';
import { useShare } from '../../links/useShare';
import { mustNotCreateAgain } from '../../api/command-outcome';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp, useConnectivity } from '../../providers/AppProviders';
import { nameOf, usePersonNames } from '../today/queries';
import { LiveRegion } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { SecretWithheld } from '../../ui/SecretWithheld';
import { Skeleton } from '../../ui/Skeleton';
import { StatusBadge } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { makeStyles, spacing } from '../../ui/theme';

type CalendarFeed = Schema<'CalendarFeed'>;

const FEEDS_KEY = ['api', '/me/calendar-feeds'] as const;
/** The name the feed gets, as it reads in the list under You. */
export const PHONE_FEED_LABEL = 'Phone calendar';
const WITHHELD_REVOKE_REASON =
  'The feed link was not received by the app; revoked to issue a new one.';

/** The API's origin plus the feed path, as `https:` (or `http:` in development). */
export function feedLink(apiBaseUrl: string, path: string): string {
  const origin = /^(https?:\/\/[^/]+)/i.exec(apiBaseUrl)?.[1] ?? '';
  return `${origin}${path}`;
}

/** The same link with the calendar scheme, which calendar apps subscribe to. */
export function calendarSchemeLink(link: string): string {
  return link.replace(/^https?:/i, 'webcal:');
}

/** An active feed of the person's that already carries every registered person. */
export function coveringFeed(
  feeds: readonly CalendarFeed[] | undefined,
  selfId: string | null,
  people: readonly string[],
): CalendarFeed | null {
  const others = people.filter((id) => id !== selfId);
  return (
    (feeds ?? []).find(
      (feed) =>
        feed.revokedAt === null && others.every((id) => feed.scope.subjectPersonIds.includes(id)),
    ) ?? null
  );
}

/** "you", "you and Maya", "you, Maya and Leo". */
export function feedPeopleText(names: readonly string[]): string {
  const all = ['you', ...names];
  if (all.length === 1) return 'you';
  return `${all.slice(0, -1).join(', ')} and ${all[all.length - 1]}`;
}

/**
 * Opens the feed in the device's calendar: the calendar scheme first, then the plain link.
 * Resolves false when the device opened neither.
 */
export async function openFeedLink(link: string): Promise<boolean> {
  try {
    await Linking.openURL(calendarSchemeLink(link));
    return true;
  } catch {
    try {
      await Linking.openURL(link);
      return true;
    } catch {
      return false;
    }
  }
}

export interface AddToCalendarProps {
  /** The people this registration is for (the account holder among them when it is theirs). */
  people: readonly string[];
  onClose: () => void;
}

/** The content of the "Add to calendar" sheet. */
export function AddToCalendar({ people, onClose }: AddToCalendarProps) {
  const styles = useStyles();
  const router = useRouter();
  const { services } = useApp();
  const { verb, share } = useShare();
  const offline = useConnectivity().reachable === false;
  const me = useApiQuery({ path: '/me' });
  const feeds = useApiQuery({ path: '/me/calendar-feeds' });
  const create = useApiCommand('post', '/me/calendar-feeds', { invalidate: [FEEDS_KEY] });
  const [opened, setOpened] = useState<boolean | null>(null);

  const selfId = me.data?.principal.personId ?? null;
  // Everyone the person may view: one feed for the family (the API checks `view` again per fetch).
  const viewable = (me.data?.authorities ?? [])
    .filter((a) => a.permissions.includes('view'))
    .map((a) => a.subjectPersonId);
  const subjects = [...new Set([...viewable, ...people.filter((id) => id !== selfId)])];
  const names = usePersonNames(subjects, me.data);
  const link = create.data ? feedLink(services.config.apiBaseUrl, create.data.path) : null;
  const withheld = mustNotCreateAgain(create.error);

  const open = async (url: string) => setOpened(await openFeedLink(url));
  const submit = async () => {
    try {
      const made = await create.submit({
        body: { label: PHONE_FEED_LABEL, subjectPersonIds: subjects },
      });
      await open(feedLink(services.config.apiBaseUrl, made.path));
    } catch {
      // create.error is rendered below.
    }
  };
  const manage = () => {
    onClose();
    router.push('/preferences' as Href);
  };

  if (link) {
    const openedText =
      opened === false
        ? 'Your calendar app did not open. Share the link to a calendar app instead.'
        : 'Your calendar app opens with the feed. Confirm there to follow it: the sessions appear, and so do later changes.';
    return (
      <View style={styles.body} testID="add-to-calendar-created">
        <StatusBadge tone="success" label="Calendar feed active" />
        <LiveRegion announcement={openedText} occurrence={opened}>
          <Text variant="body">{openedText}</Text>
        </LiveRegion>
        <Text variant="footnote" tone="muted">
          The link is shown only now. Anyone who has it can see these events until you revoke it
          under You › Notifications and calendar.
        </Text>
        <Button
          label="Open in calendar again"
          variant="secondary"
          onPress={() => void open(link)}
        />
        <Button
          label={`${verb} calendar link`}
          variant="secondary"
          onPress={() => void share(link)}
        />
        <Button label="Done" onPress={onClose} />
      </View>
    );
  }
  // Only while a read is on its way: offline (a paused read) goes on to say what is needed.
  const reading = (q: { isPending: boolean; fetchStatus: string }) =>
    q.isPending && q.fetchStatus === 'fetching';
  if (reading(feeds) || reading(me)) {
    return (
      <View style={styles.body} testID="add-to-calendar-loading">
        <Skeleton shape="line" width="80%" />
        <Skeleton shape="block" height={48} />
      </View>
    );
  }
  const covering = feeds.data ? coveringFeed(feeds.data.feeds, selfId, people) : null;
  if (covering && !create.error) {
    return (
      <View style={styles.body} testID="add-to-calendar-covered">
        <StatusBadge tone="success" label="Calendar feed active" />
        <Text variant="body">
          {`Your calendar feed "${covering.label ?? 'Calendar feed'}" already carries these sessions. A calendar that follows it shows them on its own.`}
        </Text>
        <Text variant="footnote" tone="muted">
          A feed link is shown only when it is created. To connect another calendar, create a new
          feed under You › Notifications and calendar.
        </Text>
        <Button label="Manage calendar feeds" variant="secondary" onPress={manage} />
        <Button label="Done" onPress={onClose} />
      </View>
    );
  }
  return (
    <View style={styles.body} testID="add-to-calendar-offer">
      <Text variant="body">
        {`This creates a private calendar link for ${
          me.data ? feedPeopleText(subjects.map((id) => nameOf(names, id))) : 'you and your family'
        } and opens it in your calendar app. Your calendar then follows the schedule, changes included.`}
      </Text>
      <Text variant="footnote" tone="muted">
        Anyone who has the link can see these events. You can revoke it at any time under You ›
        Preferences.
      </Text>
      {feeds.error ? (
        <Text variant="footnote" tone="muted">
          Your existing calendar feeds could not be checked. If you already follow one, you do not
          need another.
        </Text>
      ) : null}
      <Button
        label="Create link and open calendar"
        onPress={() => void submit()}
        busy={create.isProcessing}
        disabled={offline || withheld}
        accessibilityHint={offline ? 'Needs a connection' : undefined}
        testID="add-to-calendar-create"
      />
      {offline ? (
        <Text variant="footnote" tone="muted">
          Creating a calendar link needs a connection.
        </Text>
      ) : null}
      {create.error && withheld ? (
        <SecretWithheld
          error={create.error}
          what="calendar feed"
          listName="Calendar feed"
          revokePath="/me/calendar-feeds/{id}/revoke"
          revokeReason={WITHHELD_REVOKE_REASON}
          invalidate={[FEEDS_KEY]}
          onReissue={() => void submit()}
          onStartOver={() => create.reset()}
        />
      ) : create.error ? (
        <CommandError error={create.error} onRetry={() => void submit()} />
      ) : null}
    </View>
  );
}

const useStyles = makeStyles(() => ({
  body: { gap: spacing.md, paddingHorizontal: spacing.lg, paddingBottom: spacing.lg },
}));
