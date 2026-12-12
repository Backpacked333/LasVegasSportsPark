/**
 * One conversation through the park (SPK-COMMS-010 **Proposed**, PA-12; handoff M 4d and the "Team
 * chat" of M 1i): the header, the messages by day, the event a message is about with "Going" in
 * place, messages on their way, and the composer with quick replies.
 *
 * - Reads `GET /v1/message-threads/{id}/messages` (re-read every 20 s while open: there is no push,
 *   DEC-020 and DEC-062 are pending) and marks what the other side wrote as read
 *   (`POST /v1/message-threads/{id}/read`), which also clears the inbox notice about it.
 * - A sent message shows at once as "Sending"; a failure shows "Not sent" with Try again under the
 *   same idempotency key (`useOutgoing`). No Undo: the writer withdraws a message instead
 *   (`POST .../withdraw`), and both sides then read "Message withdrawn".
 * - An event card answers "Going" with the existing availability command (`useGameAnswer`,
 *   `POST /v1/fixtures/{id}/availability`), for each person this account may answer for.
 * - In a team thread a family's answer goes to the coach only (the family's own conversation with
 *   the coach, `replyToMessageId`), and is shown under the post it answers with words that say so.
 * - Neither side's phone number or email is read or shown here: people are named, nothing else.
 * - Offline, sending is disabled with the reason; nothing is queued.
 */
import type { Schema } from '@sportspark/api-client';
import { useRouter } from 'expo-router';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp, useConnectivity, useNow } from '../../providers/AppProviders';
import { LiveRegion } from '../../ui/announce';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { BottomBarInsetContext } from '../../ui/Screen';
import { StateView } from '../../ui/StateView';
import { Text } from '../../ui/Text';
import {
  fonts,
  layout,
  makeStyles,
  MIN_TOUCH_SIZE,
  radius,
  spacing,
  useTheme,
} from '../../ui/theme';
import { useGameAnswer } from '../home/answers';
import { fixtureAcceptsRsvp } from '../today/status';
import { formatDay, formatTime, formatWhen, localDayKey, zoneOf } from '../today/time';
import {
  MESSAGE_READS,
  notSentWords,
  useOutgoing,
  type Outgoing,
  type OutgoingTarget,
} from './outgoing';

type ThreadMessage = Schema<'ThreadMessage'>;
type ThreadReply = Schema<'ThreadReply'>;
type EventCardData = Schema<'ThreadEventCard'>;
type FixtureDetail = Schema<'FixtureDetail'>;

/** Room for the demo banner over the bottom of the screen (src/demo/DemoOverlay.tsx). */
const DEMO_BANNER_ROOM = 104;
export const SENDING_NEEDS_CONNECTION = 'Sending needs a connection.';
export const WITHDRAWN_WORDS = 'Message withdrawn';
export const PRIVATE_BOTH_WAYS =
  'Sent through the park. Phone numbers and email addresses stay private both ways.';

/** A person an event card can answer "Going" for. */
export interface GoingPerson {
  personId: string;
  name: string;
  self: boolean;
  mayAnswer: boolean;
}

export interface ThreadViewProps {
  title: string;
  subtitle: string;
  /** The person the avatar is of (an id only picks its colour). */
  avatarId?: string;
  /** The name the avatar's initials come from, when the title adds a word ("Coach Ana Ruiz"). */
  avatarName?: string;
  kind: 'direct' | 'team';
  viewerSide: 'family' | 'coach';
  /** The conversation whose messages are listed; null before the first message. */
  threadId: string | null;
  /** Where the composer writes (a family's answer in a team thread goes to the coach only). */
  target: OutgoingTarget;
  /** Writing is possible: the switch is on and the conversation takes messages. */
  canPost: boolean;
  /** Why writing is not possible, in plain words. */
  closedReason?: string | null;
  maxBodyLength: number;
  /** The event the next message is about (the screen was opened from it). */
  pendingAbout?: EventCardData | null;
  quick?: readonly string[];
  goingPeople?: readonly GoingPerson[];
  placeholder: string;
  emptyText: string;
  /** Above the messages: a notice, a chooser. */
  top?: ReactNode;
  testID?: string;
}

function dayLabel(iso: string, now: Date, zone: string): string {
  const key = localDayKey(iso, zone);
  if (key === localDayKey(now, zone)) return 'Today';
  if (key === localDayKey(new Date(now.getTime() - 86_400_000), zone)) return 'Yesterday';
  return formatDay(iso, zone);
}

function GoingRow({
  fixture,
  person,
  named,
}: {
  fixture: FixtureDetail;
  person: GoingPerson;
  /** Name the person on the control (more than one person can be answered for). */
  named: boolean;
}) {
  const styles = useStyles();
  const theme = useTheme();
  const offline = useConnectivity().reachable === false;
  const { shown, answer } = useGameAnswer({
    fixture,
    personId: person.personId,
    personName: person.name,
    self: person.self,
    selfId: person.self ? person.personId : null,
  });
  if (shown === 'available') {
    return (
      <View style={styles.goingDone} testID="message-event-going-done">
        <Icon name="check_circle" size={18} color={theme.colors.success} />
        <Text variant="footnote" style={styles.bold}>
          {person.self ? "You're going" : `${person.name} is going`}
        </Text>
      </View>
    );
  }
  const disabled = offline || !person.mayAnswer;
  return (
    <Pressable
      onPress={() => answer('available')}
      disabled={disabled}
      accessibilityRole="button"
      accessibilityLabel={person.self ? 'Going' : `Going, ${person.name}`}
      accessibilityState={{ disabled }}
      style={[styles.going, disabled ? styles.dim : null]}
      testID="message-event-going"
    >
      <Text style={styles.goingText}>{named ? `${person.name}: Going` : 'Going'}</Text>
    </Pressable>
  );
}

export function EventCard({
  card,
  people = [],
  now,
}: {
  card: EventCardData;
  people?: readonly GoingPerson[];
  now: Date;
}) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const zone = zoneOf(card.timezone).zone;
  const cancelled = card.status === 'canceled';
  const open =
    fixtureAcceptsRsvp(card.status) &&
    !!card.scheduledStart &&
    now.getTime() < Date.parse(card.scheduledStart);
  const fixture = useApiQuery({
    path: '/fixtures/{id}',
    request: { path: { id: card.id } },
    enabled: open && people.length > 0,
  });
  const when = card.scheduledStart ? formatWhen(card.scheduledStart, zone) : null;
  return (
    <View style={[styles.event, cancelled ? styles.eventCancelled : null]} testID="message-event">
      <Pressable
        onPress={() => router.push(`/fixtures/${card.id}`)}
        accessibilityRole="link"
        accessibilityLabel={`${card.title}${cancelled ? ', cancelled' : ''}${when ? `, ${when}` : ''}`}
        accessibilityHint="Opens the game"
        style={styles.eventHead}
        testID="message-event-open"
      >
        {cancelled ? <Text style={styles.cross}>✕</Text> : null}
        <Icon name="sports_soccer" size={18} color={theme.colors.textMuted} />
        <View style={styles.flex}>
          <Text variant="callout" style={styles.bold}>
            {card.title}
            {cancelled ? ' cancelled' : ''}
          </Text>
          {when ? (
            <Text variant="footnote" tone="muted">
              {when}
            </Text>
          ) : null}
        </View>
      </Pressable>
      {open && fixture.data ? (
        <View style={styles.goingRow}>
          {people.map((person) => (
            <GoingRow
              key={person.personId}
              fixture={fixture.data as FixtureDetail}
              person={person}
              named={people.length > 1}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function Withdraw({ threadId, messageId }: { threadId: string; messageId: string }) {
  const styles = useStyles();
  const [asking, setAsking] = useState(false);
  const command = useApiCommand('post', '/message-threads/{id}/messages/{messageId}/withdraw', {
    invalidate: MESSAGE_READS,
  });
  const offline = useConnectivity().reachable === false;
  if (!asking) {
    return (
      <Pressable
        onPress={() => setAsking(true)}
        accessibilityRole="button"
        accessibilityLabel="Withdraw this message"
        hitSlop={12}
        testID="message-withdraw"
      >
        <Text variant="footnote" tone="accent" style={styles.bold}>
          Withdraw
        </Text>
      </Pressable>
    );
  }
  return (
    <View style={styles.confirm} testID="message-withdraw-confirm">
      <Text variant="footnote">
        Withdraw this message? The other side will see that a message was withdrawn, not what it
        said.
      </Text>
      {command.error ? (
        <LiveRegion announcement="The message was not withdrawn." occurrence={command.error}>
          <Text variant="footnote" tone="danger">
            {offline
              ? 'Withdrawing needs a connection.'
              : 'The message was not withdrawn. Try again.'}
          </Text>
        </LiveRegion>
      ) : null}
      <View style={styles.confirmRow}>
        <Button
          label="Withdraw"
          variant="destructive"
          busy={command.isProcessing}
          disabled={offline}
          onPress={() => {
            void command
              .submit({ path: { id: threadId, messageId }, body: {} })
              .then(() => setAsking(false))
              .catch(() => undefined);
          }}
        />
        <Button label="Keep it" variant="text" onPress={() => setAsking(false)} />
      </View>
    </View>
  );
}

function Bubble({
  mine,
  who,
  authorId,
  body,
  withdrawn,
  meta,
  children,
  label,
}: {
  mine: boolean;
  who: string;
  authorId: string;
  body: string | null;
  withdrawn: boolean;
  meta: string;
  label?: string | null;
  children?: ReactNode;
}) {
  const styles = useStyles();
  return (
    <View style={[styles.line, mine ? styles.lineMine : null]}>
      {mine ? null : <Avatar name={who} id={authorId} size={32} decorative />}
      <View style={[styles.column, mine ? styles.columnMine : null]}>
        {label ? (
          <Text variant="footnote" tone="muted" style={styles.bold}>
            {label}
          </Text>
        ) : null}
        <View
          style={[styles.bubble, mine ? styles.bubbleMine : styles.bubbleTheirs]}
          accessible
          accessibilityLabel={`${mine ? 'You' : who}, ${meta}: ${withdrawn ? WITHDRAWN_WORDS : (body ?? '')}`}
        >
          {withdrawn ? (
            <Text variant="callout" style={[styles.withdrawn, mine ? styles.textMine : null]}>
              {WITHDRAWN_WORDS}
            </Text>
          ) : (
            <Text variant="callout" style={mine ? styles.textMine : null}>
              {body}
            </Text>
          )}
        </View>
        <View style={styles.metaRow}>
          <Text variant="footnote" tone="muted">
            {mine ? meta : `${who} · ${meta}`}
          </Text>
          {children}
        </View>
      </View>
    </View>
  );
}

function PendingBubble({
  item,
  onRetry,
  onRemove,
  offline,
}: {
  item: Outgoing;
  onRetry: () => void;
  onRemove: () => void;
  offline: boolean;
}) {
  const styles = useStyles();
  const failed = item.state === 'failed';
  const words = failed ? notSentWords(item.error) : 'Sending';
  return (
    <View style={[styles.line, styles.lineMine]} testID={`message-outgoing-${item.state}`}>
      <View style={[styles.column, styles.columnMine]}>
        <View
          style={[styles.bubble, styles.bubbleMine, failed ? styles.bubbleFailed : styles.dim]}
          accessible
          accessibilityLabel={`You, ${failed ? 'not sent' : 'sending'}: ${item.body}`}
        >
          <Text variant="callout" style={failed ? null : styles.textMine}>
            {item.body}
          </Text>
        </View>
        <LiveRegion announcement={failed ? words : null} occurrence={item.error}>
          <Text variant="footnote" tone={failed ? 'danger' : 'muted'}>
            {words}
          </Text>
        </LiveRegion>
        {failed ? (
          <View style={styles.confirmRow}>
            <Button label="Try again" variant="tonal" disabled={offline} onPress={onRetry} />
            <Button label="Remove" variant="text" onPress={onRemove} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function ThreadView({
  title,
  subtitle,
  avatarId,
  avatarName,
  kind,
  viewerSide,
  threadId,
  target,
  canPost,
  closedReason,
  maxBodyLength,
  pendingAbout,
  quick = [],
  goingPeople = [],
  placeholder,
  emptyText,
  top,
  testID = 'message-thread',
}: ThreadViewProps) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const insets = useContext(SafeAreaInsetsContext);
  const bottomBar = useContext(BottomBarInsetContext);
  // The demo banner lies over the bottom of every screen (development demo mode only): the
  // composer keeps clear of it so a presenter can write.
  const demoBanner = useApp().services.config.appMode === 'demo' ? DEMO_BANNER_ROOM : 0;
  const now = useNow();
  const offline = useConnectivity().reachable === false;
  const outgoing = useOutgoing(target);
  const listed = threadId ?? (kind === 'direct' ? outgoing.openedThreadId : null);
  const messages = useApiQuery({
    path: '/message-threads/{id}/messages',
    request: { path: { id: listed ?? '' }, query: { limit: 200 } },
    enabled: !!listed,
    refetchInterval: 20_000,
  });
  const items: ThreadMessage[] = messages.data?.items ?? [];
  // Times read on the clock of the place the team plays at, when a game in the thread names it.
  const zone = zoneOf(
    pendingAbout?.timezone,
    items.find((m) => m.about?.timezone)?.about?.timezone,
  ).zone;
  const [draft, setDraft] = useState('');
  const [replyTo, setReplyTo] = useState<{ messageId: string; who: string } | null>(null);
  const scroller = useRef<ScrollView>(null);

  // What the other side wrote is read once it is on screen.
  const read = useApiCommand('post', '/message-threads/{id}/read', {
    invalidate: [
      ['api', '/me/inbox'],
      ['api', '/me/message-threads'],
    ],
  });
  const marked = useRef(0);
  const newestOther = items.reduce((seq, m) => (m.mine ? seq : Math.max(seq, m.seq)), 0);
  const submitRead = read.submit;
  useEffect(() => {
    if (!listed || newestOther <= marked.current) return;
    marked.current = newestOther;
    void submitRead({ path: { id: listed }, body: { throughSeq: newestOther } }).catch(
      () => undefined,
    );
  }, [listed, newestOther, submitRead]);

  // A message that arrives while the screen is open is announced; what was there on opening is not.
  const first = useRef<number | null>(null);
  if (first.current === null && messages.data) first.current = newestOther;
  const arrived = items.filter((m) => !m.mine && first.current !== null && m.seq > first.current);
  const latest = arrived[arrived.length - 1];
  const announcement = latest ? `New message from ${latest.author.displayName}` : null;

  const familyInTeam = kind === 'team' && viewerSide === 'family';
  const aboutPending =
    pendingAbout && !items.some((m) => m.about?.id === pendingAbout.id) ? pendingAbout : null;
  const tooLong = draft.trim().length > maxBodyLength;
  const reason = !canPost
    ? (closedReason ?? null)
    : offline
      ? SENDING_NEEDS_CONNECTION
      : tooLong
        ? `A message can be up to ${maxBodyLength} characters.`
        : null;
  const blocked = !canPost || offline;

  const send = (text: string) => {
    if (blocked || !text.trim() || text.trim().length > maxBodyLength) return;
    outgoing.send(text, {
      about: aboutPending ? { type: 'fixture', id: aboutPending.id } : null,
      replyToMessageId: replyTo?.messageId ?? null,
    });
    setDraft('');
    setReplyTo(null);
  };

  const replyLine = (reply: ThreadReply) => {
    const mine = reply.mine;
    const about = reply.subject ? ` about ${reply.subject.displayName}` : '';
    const label =
      viewerSide === 'coach'
        ? reply.authorSide === 'family'
          ? `${reply.author.displayName}${about} · to you only`
          : `To ${reply.subject ? `${reply.subject.displayName}'s family` : 'the family'} only`
        : mine
          ? 'Only the coach sees this'
          : 'The coach, to you only';
    return (
      <View key={reply.id} style={styles.reply} testID="message-reply">
        <Bubble
          mine={mine}
          who={reply.author.displayName}
          authorId={reply.author.personId}
          body={reply.body}
          withdrawn={reply.withdrawn}
          meta={formatTime(reply.createdAt, zone)}
          label={label}
        >
          {mine && !reply.withdrawn ? (
            <Withdraw threadId={reply.threadId} messageId={reply.id} />
          ) : viewerSide === 'coach' && reply.authorSide === 'family' ? (
            <Pressable
              onPress={() => router.push(`/messages/thread/${reply.threadId}`)}
              accessibilityRole="link"
              hitSlop={12}
            >
              <Text variant="footnote" tone="accent" style={styles.bold}>
                Answer
              </Text>
            </Pressable>
          ) : null}
        </Bubble>
      </View>
    );
  };

  let lastDay = '';
  return (
    <KeyboardAvoidingView
      style={styles.page}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      testID={testID}
    >
      <View style={[styles.bar, { paddingTop: (insets?.top ?? 0) + spacing.xs }]}>
        <Pressable
          onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))}
          accessibilityRole="button"
          accessibilityLabel="Back"
          style={styles.barButton}
        >
          <Icon name="arrow_back" size={24} color={theme.colors.primary} />
        </Pressable>
        <Avatar name={avatarName ?? title} id={avatarId} size={44} decorative />
        <View style={styles.flex}>
          <Text style={styles.title} accessibilityRole="header">
            {title}
          </Text>
          <Text variant="footnote" tone="muted">
            {subtitle}
          </Text>
        </View>
      </View>

      <ScrollView
        ref={scroller}
        style={styles.flex}
        contentContainerStyle={styles.thread}
        onContentSizeChange={() => scroller.current?.scrollToEnd({ animated: false })}
        keyboardShouldPersistTaps="handled"
      >
        {top}
        <Text variant="footnote" tone="muted" style={styles.center}>
          {PRIVATE_BOTH_WAYS}
        </Text>
        {listed && messages.error && !messages.data ? (
          <StateView
            variant="error"
            error={messages.error}
            onRetry={() => void messages.refetch()}
          />
        ) : null}
        {listed && messages.isLoading ? <StateView variant="loading" label="messages" /> : null}
        {(!listed || messages.data) && items.length === 0 && outgoing.items.length === 0 ? (
          <Text variant="callout" tone="muted" style={styles.center} testID="message-empty">
            {emptyText}
          </Text>
        ) : null}
        {items.map((message) => {
          const day = dayLabel(message.createdAt, now, zone);
          const showDay = day !== lastDay;
          lastDay = day;
          const time = formatTime(message.createdAt, zone);
          const meta =
            kind === 'team' && message.readCount !== null && message.audienceCount !== null
              ? `${time} · Read by ${message.readCount} of ${message.audienceCount}`
              : message.mine && message.readByOtherSide
                ? `${time} · Read`
                : time;
          return (
            <View key={message.id} style={styles.block} testID="message-item">
              {showDay ? (
                <Text variant="footnote" tone="muted" style={styles.center}>
                  {day}
                </Text>
              ) : null}
              {message.replyTo ? (
                <Text variant="footnote" tone="muted" style={message.mine ? styles.right : null}>
                  {`Answering the team post${message.replyTo.preview ? `: ${message.replyTo.preview}` : ''}`}
                </Text>
              ) : null}
              {message.about ? (
                <EventCard
                  card={message.about}
                  people={viewerSide === 'family' ? goingPeople : []}
                  now={now}
                />
              ) : null}
              <Bubble
                mine={message.mine}
                who={message.author.displayName}
                authorId={message.author.personId}
                body={message.body}
                withdrawn={message.withdrawn}
                meta={meta}
                label={kind === 'team' ? 'To everyone on the team' : null}
              >
                {message.mine && !message.withdrawn ? (
                  <Withdraw threadId={message.threadId} messageId={message.id} />
                ) : familyInTeam && canPost && !message.withdrawn ? (
                  <Pressable
                    onPress={() =>
                      setReplyTo({ messageId: message.id, who: message.author.displayName })
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`Answer ${message.author.displayName}`}
                    accessibilityHint="Only the coach sees your answer"
                    hitSlop={12}
                    testID="message-answer"
                  >
                    <Text variant="footnote" tone="accent" style={styles.bold}>
                      Answer the coach
                    </Text>
                  </Pressable>
                ) : null}
              </Bubble>
              {message.replies.map(replyLine)}
            </View>
          );
        })}
        {aboutPending ? (
          <EventCard
            card={aboutPending}
            people={viewerSide === 'family' ? goingPeople : []}
            now={now}
          />
        ) : null}
        {outgoing.items.map((item) => (
          <PendingBubble
            key={item.localId}
            item={item}
            offline={offline}
            onRetry={() => outgoing.retry(item.localId)}
            onRemove={() => outgoing.remove(item.localId)}
          />
        ))}
        <LiveRegion announcement={announcement} occurrence={latest?.id} />
      </ScrollView>

      <View
        style={[
          styles.composer,
          {
            paddingBottom: spacing.md + demoBanner + (bottomBar > 0 ? 0 : (insets?.bottom ?? 0)),
          },
        ]}
      >
        {familyInTeam && canPost ? (
          <View style={styles.replyingRow}>
            <Text variant="footnote" tone="muted" style={styles.flex} testID="message-private-note">
              {replyTo
                ? `Answering ${replyTo.who}. Only the coach sees your answer.`
                : 'Only the coach sees what you write here.'}
            </Text>
            {replyTo ? (
              <Pressable
                onPress={() => setReplyTo(null)}
                accessibilityRole="button"
                accessibilityLabel="Stop answering this post"
                hitSlop={12}
              >
                <Icon name="close" size={18} color={theme.colors.textMuted} />
              </Pressable>
            ) : null}
          </View>
        ) : null}
        {kind === 'team' && viewerSide === 'coach' && canPost ? (
          <Text variant="footnote" tone="muted">
            Everyone on the team sees what you post here.
          </Text>
        ) : null}
        {canPost && quick.length > 0 ? (
          // Handoff M 4d: one row that scrolls sideways, so the thread keeps its room.
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={styles.replies}
            accessibilityLabel="Quick replies"
          >
            {quick.map((text) => (
              <Pressable
                key={text}
                onPress={() => send(text)}
                disabled={blocked}
                accessibilityRole="button"
                accessibilityLabel={`Send: ${text}`}
                accessibilityState={{ disabled: blocked }}
                style={[styles.quick, blocked ? styles.dim : null]}
              >
                <Text style={styles.quickText}>{text}</Text>
              </Pressable>
            ))}
          </ScrollView>
        ) : null}
        {canPost ? (
          <View style={styles.inputRow}>
            <TextInput
              value={draft}
              onChangeText={setDraft}
              editable={!offline}
              multiline
              placeholder={placeholder}
              placeholderTextColor={theme.colors.textMuted}
              accessibilityLabel={placeholder}
              style={styles.input}
              testID="message-input"
            />
            <Pressable
              onPress={() => send(draft)}
              disabled={blocked || tooLong || draft.trim().length === 0}
              accessibilityRole="button"
              accessibilityLabel="Send"
              accessibilityState={{ disabled: blocked || tooLong || draft.trim().length === 0 }}
              style={[
                styles.send,
                blocked || tooLong || draft.trim().length === 0 ? styles.dim : null,
              ]}
              testID="message-send"
            >
              <Icon name="arrow_upward" size={22} color={theme.colors.primaryText} />
            </Pressable>
          </View>
        ) : null}
        {reason ? (
          <Text variant="footnote" tone="muted" testID="message-composer-reason">
            {reason}
          </Text>
        ) : null}
      </View>
    </KeyboardAvoidingView>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  page: { flex: 1 },
  flex: { flex: 1 },
  bold: { ...fonts.bold },
  center: { textAlign: 'center' },
  right: { textAlign: 'right' },
  dim: { opacity: 0.6 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  barButton: {
    minWidth: MIN_TOUCH_SIZE,
    minHeight: MIN_TOUCH_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: { ...fonts.bold, fontSize: 17, lineHeight: 22, color: colors.text },
  thread: { padding: layout.gutter, gap: spacing.md },
  block: { gap: spacing.sm },
  line: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  lineMine: { justifyContent: 'flex-end' },
  column: { maxWidth: '82%', gap: spacing.xs, alignItems: 'flex-start' },
  columnMine: { alignItems: 'flex-end' },
  bubble: { paddingHorizontal: spacing.md, paddingVertical: spacing.sm, borderRadius: radius.lg },
  bubbleMine: { backgroundColor: colors.primary },
  bubbleTheirs: { backgroundColor: colors.background, borderWidth: 1, borderColor: colors.border },
  bubbleFailed: {
    backgroundColor: colors.background,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  textMine: { color: colors.primaryText },
  withdrawn: { fontStyle: 'italic' },
  metaRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.md },
  reply: { paddingLeft: spacing.xl },
  event: {
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  eventCancelled: { borderColor: colors.danger },
  eventHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    minHeight: MIN_TOUCH_SIZE,
  },
  cross: { ...fonts.bold, color: colors.danger },
  goingRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'flex-end', gap: spacing.sm },
  going: {
    minHeight: MIN_TOUCH_SIZE,
    paddingHorizontal: spacing.lg,
    justifyContent: 'center',
    borderRadius: radius.pill,
    backgroundColor: colors.tonal,
  },
  goingText: { ...fonts.bold, fontSize: 14, color: colors.onTonal },
  goingDone: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    minHeight: MIN_TOUCH_SIZE,
  },
  confirm: {
    gap: spacing.sm,
    padding: spacing.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  confirmRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  composer: {
    padding: spacing.md,
    gap: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  replyingRow: { flexDirection: 'row', alignItems: 'center', gap: spacing.sm },
  replies: { flexDirection: 'row', gap: spacing.sm },
  quick: {
    paddingHorizontal: spacing.md,
    minHeight: MIN_TOUCH_SIZE,
    justifyContent: 'center',
    borderRadius: radius.pill,
    borderWidth: 1,
    borderColor: colors.control,
  },
  quickText: { ...fonts.semibold, fontSize: 14, color: colors.text },
  inputRow: { flexDirection: 'row', alignItems: 'flex-end', gap: spacing.sm },
  input: {
    flex: 1,
    minHeight: 48,
    maxHeight: 120,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
    borderRadius: radius.lg,
    backgroundColor: colors.surface,
    color: colors.text,
  },
  send: {
    width: MIN_TOUCH_SIZE,
    height: MIN_TOUCH_SIZE,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primary,
  },
}));
