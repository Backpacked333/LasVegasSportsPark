/**
 * Coach · Messages (staff redesign Phase 8 item 4; SPK-COMMS-010 **Proposed**, PA-12; decision
 * records DEC-108 to DEC-110). The coach's end of the conversations the parent app opens (mobile
 * M 4d "Message the coach" and "Team chat"), phone first.
 *
 * - The list: for each team the coach coaches (`GET /v1/me/team-entries`), the team's thread and the
 *   families' conversations (`GET /v1/me/message-threads?side=coach`), with what is unread.
 * - The team's thread: the coach posts to everyone on the team, each post shows "Read by 7 of 9",
 *   and a post can carry a game (an event card the parent answers "Going" on). A parent's answer is
 *   private: it is shown under the post, marked "to you only", and the coach answers it in that
 *   family's conversation.
 * - A family's conversation: one family and the team's coaches, about one participant. Neither side
 *   sees the other's phone number or email; this screen reads names only.
 * - Sending keeps what was typed until the API has taken it; a failure shows the error with "Try
 *   again" under the same idempotency key. The writer can withdraw a message: both sides then read
 *   "Message withdrawn".
 * - Capability `coach_messaging` off: the turned-off state, with what was already written still
 *   readable and nothing to send.
 * - "Text them" (an SMS for families who have not opened the app) is a **Pending decision**
 *   (DEC-020, DEC-062) and stays disabled with that tag. Polls are not built.
 */
import type { Schema } from '@sportspark/api-client';
import { useEffect, useId, useRef, useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp, useNow } from '../../providers/AppProviders';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { CapabilityGate } from '../../ui/CapabilityGate';
import { Icon } from '../../ui/Icon';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Skeleton, SkeletonGroup } from '../../ui/Skeleton';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { captainedEntries, type FixtureDetail, type MyTeamEntry } from './coach-model';
import { clockOf, CrewHero, dayLabelOf, ProposedTag } from './crew-ui';
import './crew.css';

type MessageThread = Schema<'MessageThread'>;
type ThreadMessage = Schema<'ThreadMessage'>;
type ThreadReply = Schema<'ThreadReply'>;
type EventCard = Schema<'ThreadEventCard'>;

export const COACH_MESSAGING = 'coach_messaging' as const;
export const TEXT_THEM_DECISIONS = 'DEC-020, DEC-062';

/** The reads a message, a read mark or a withdrawal changes. */
const MESSAGE_READS: readonly (readonly unknown[])[] = [
  ['api', '/me/message-threads'],
  ['api', '/message-threads/{id}/messages'],
];

/** What is open: an existing conversation, or a team whose thread has no post yet. */
type Open = { threadId: string } | { newTeamEntryId: string };

function when(iso: string, timeZone?: string | null): string {
  return `${dayLabelOf(iso, timeZone)} · ${clockOf(iso, timeZone)}`;
}

function familyLabel(thread: Pick<MessageThread, 'family' | 'subject'>): string {
  const family = thread.family?.displayName ?? 'A family';
  return thread.subject ? `${family} · about ${thread.subject.displayName}` : family;
}

function EventCardView({ card }: { card: EventCard }) {
  const cancelled = card.status === 'canceled';
  return (
    <div className="msg-event" data-cancelled={cancelled || undefined}>
      <Icon name="event" size={18} />
      <span>
        <strong>
          {card.title}
          {cancelled ? ' · cancelled' : ''}
        </strong>
        {card.scheduledStart ? (
          <span className="crew-meta"> · {when(card.scheduledStart, card.timezone)}</span>
        ) : null}
      </span>
    </div>
  );
}

function WithdrawButton({ threadId, messageId }: { threadId: string; messageId: string }) {
  const { online } = useApp();
  const [asking, setAsking] = useState(false);
  const withdraw = useApiCommand('post', '/message-threads/{id}/messages/{messageId}/withdraw', {
    invalidate: MESSAGE_READS,
  });
  if (!asking) {
    return (
      <button type="button" className="msg-link" onClick={() => setAsking(true)}>
        Withdraw
      </button>
    );
  }
  return (
    <span className="msg-confirm" role="group" aria-label="Withdraw this message?">
      <span className="crew-meta">
        Withdraw? They will see that a message was withdrawn, not what it said.
      </span>
      <Button
        variant="secondary"
        className="button-sm"
        busy={withdraw.isProcessing}
        disabled={!online}
        onClick={() => {
          void withdraw
            .submit({ path: { id: threadId, messageId }, body: {} })
            .then(() => setAsking(false))
            .catch(() => undefined);
        }}
      >
        Withdraw it
      </Button>
      <Button variant="secondary" className="button-sm" onClick={() => setAsking(false)}>
        Keep it
      </Button>
      {withdraw.error ? <StateView variant="error" error={withdraw.error} /> : null}
    </span>
  );
}

function ReplyView({
  reply,
  onAnswer,
  canPost,
  timeZone,
}: {
  reply: ThreadReply;
  onAnswer: () => void;
  canPost: boolean;
  timeZone: string | null;
}) {
  const fromFamily = reply.authorSide === 'family';
  const about = reply.subject ? ` about ${reply.subject.displayName}` : '';
  return (
    <li className="msg msg-reply" data-mine={reply.mine || undefined}>
      <span className="msg-who">
        {fromFamily
          ? `${reply.author.displayName}${about}`
          : `${reply.mine ? 'You' : reply.author.displayName}, to ${reply.subject ? `${reply.subject.displayName}'s family` : 'the family'}`}{' '}
        <StatusBadge tone="info" label={fromFamily ? 'To you only' : 'To them only'} size="sm" />
      </span>
      <span className="msg-body">{reply.withdrawn ? <em>Message withdrawn</em> : reply.body}</span>
      <span className="msg-meta">
        <span className="crew-meta">{when(reply.createdAt, timeZone)}</span>
        {fromFamily && canPost ? (
          <button type="button" className="msg-link" onClick={onAnswer}>
            Answer {reply.author.displayName}
          </button>
        ) : null}
        {reply.mine && !reply.withdrawn ? (
          <WithdrawButton threadId={reply.threadId} messageId={reply.id} />
        ) : null}
      </span>
    </li>
  );
}

interface Answering {
  threadId: string;
  replyToMessageId: string;
  who: string;
}

function Conversation({
  thread,
  team,
  fixtures,
  enabled,
  onBack,
  onOpened,
}: {
  thread: MessageThread | null;
  team: MyTeamEntry | null;
  fixtures: readonly FixtureDetail[];
  enabled: boolean;
  onBack: () => void;
  onOpened: (threadId: string) => void;
}) {
  const { online } = useApp();
  const now = useNow(30_000);
  const inputId = useId();
  const reasonId = useId();
  const pendingId = useId();
  const titleId = useId();
  const kind = thread?.kind ?? 'team';
  const teamEntryId = thread?.contextId ?? team?.teamEntry.id ?? '';
  const name = thread?.contextName ?? team?.teamName ?? 'Team';
  const [draft, setDraft] = useState('');
  const [eventId, setEventId] = useState('');
  const [answering, setAnswering] = useState<Answering | null>(null);

  const messages = useApiQuery({
    path: '/message-threads/{id}/messages',
    request: { path: { id: thread?.id ?? '' }, query: { limit: 200 } },
    enabled: !!thread,
    refetchInterval: 20_000,
  });
  const items: ThreadMessage[] = messages.data?.items ?? [];

  const open = useApiCommand('post', '/message-threads');
  const post = useApiCommand('post', '/message-threads/{id}/messages', {
    invalidate: MESSAGE_READS,
  });
  const read = useApiCommand('post', '/message-threads/{id}/read', {
    invalidate: [['api', '/me/message-threads']],
  });

  // What the family wrote is read once it is on screen.
  const marked = useRef(0);
  const newestOther = items.reduce((seq, m) => (m.mine ? seq : Math.max(seq, m.seq)), 0);
  const submitRead = read.submit;
  const threadId = thread?.id ?? null;
  useEffect(() => {
    if (!threadId || newestOther <= marked.current) return;
    marked.current = newestOther;
    void submitRead({ path: { id: threadId }, body: { throughSeq: newestOther } }).catch(
      () => undefined,
    );
  }, [threadId, newestOther, submitRead]);

  // Times read on the clock of the place the team plays at (SPK-SCHED-008), from its games.
  const zone =
    fixtures.find((f) => f.home.entryId === teamEntryId || f.away?.entryId === teamEntryId)?.venue
      ?.timezone ?? null;
  const maxLength = thread?.maxBodyLength ?? 1000;
  const text = draft.trim();
  const tooLong = text.length > maxLength;
  const canPost = enabled && (thread ? thread.canPost : true);
  const upcoming = fixtures.filter(
    (f) =>
      (f.home.entryId === teamEntryId || f.away?.entryId === teamEntryId) &&
      !!f.scheduledStart &&
      new Date(f.scheduledStart).getTime() > now.getTime() &&
      f.status !== 'canceled',
  );

  const send = async () => {
    if (!text || tooLong || !online || !canPost) return;
    try {
      let target = answering?.threadId ?? thread?.id ?? null;
      if (!target) {
        const opened = await open.submit({
          body: { kind: 'team', contextType: 'team_entry', contextId: teamEntryId },
        });
        target = opened.id;
      }
      await post.submit({
        path: { id: target },
        body: {
          body: text,
          ...(answering ? { replyToMessageId: answering.replyToMessageId } : {}),
          ...(!answering && kind === 'team' && eventId
            ? { about: { type: 'fixture' as const, id: eventId } }
            : {}),
        },
      });
      setDraft('');
      setEventId('');
      setAnswering(null);
      // The list has the new thread by now (the post re-read it): show it as that thread.
      if (!thread && !answering) onOpened(target);
    } catch {
      // The error shows under the composer; what was typed is kept.
    }
  };
  const failure = post.error ?? open.error;
  const label = answering
    ? `Private answer to ${answering.who}`
    : kind === 'team'
      ? `Message to ${name}`
      : `Message to ${thread ? familyLabel(thread) : 'the family'}`;

  return (
    <div className="crew-body">
      <section className="crew-card" aria-labelledby={titleId}>
        <div className="crew-card-head">
          <Button variant="secondary" className="button-sm" onClick={onBack}>
            <Icon name="arrow_back" size={18} /> Messages
          </Button>
        </div>
        <h3 id={titleId}>{kind === 'team' ? name : thread ? familyLabel(thread) : name}</h3>
        <p className="crew-meta">
          {kind === 'team'
            ? 'Everyone on the team sees what you post here. A parent’s answer comes to you only. Phone numbers and email addresses stay hidden both ways.'
            : `${name} · through the park. Phone numbers and email addresses stay hidden both ways.`}
        </p>
        {thread && messages.error && !messages.data ? (
          <StateView
            variant="error"
            error={messages.error}
            onRetry={() => void messages.refetch()}
          />
        ) : null}
        {thread && messages.isLoading ? <StateView variant="loading" label="messages" /> : null}
        {(!thread || messages.data) && items.length === 0 ? (
          <p className="crew-empty">
            {kind === 'team' ? 'No posts yet. Write the first one below.' : 'No messages yet.'}
          </p>
        ) : null}
        <ol className="msg-list" aria-label="Messages">
          {items.map((message) => (
            <li key={message.id} className="msg" data-mine={message.mine || undefined}>
              <span className="msg-who">
                {message.mine ? 'You' : message.author.displayName}
                {kind === 'team' ? ' · to everyone' : ''}
              </span>
              {message.replyTo ? (
                <span className="crew-meta">
                  Answering the team post
                  {message.replyTo.preview ? `: ${message.replyTo.preview}` : ''}
                </span>
              ) : null}
              {message.about ? <EventCardView card={message.about} /> : null}
              <span className="msg-body">
                {message.withdrawn ? <em>Message withdrawn</em> : message.body}
              </span>
              <span className="msg-meta">
                <span className="crew-meta">
                  {when(message.createdAt, zone)}
                  {message.readCount !== null && message.audienceCount !== null
                    ? ` · Read by ${message.readCount} of ${message.audienceCount}`
                    : message.mine && message.readByOtherSide
                      ? ' · Read'
                      : ''}
                </span>
                {message.mine && !message.withdrawn ? (
                  <WithdrawButton threadId={message.threadId} messageId={message.id} />
                ) : null}
              </span>
              {message.replies.length > 0 ? (
                <ol className="msg-replies" aria-label="Private answers">
                  {message.replies.map((reply) => (
                    <ReplyView
                      key={reply.id}
                      reply={reply}
                      canPost={enabled}
                      timeZone={zone}
                      onAnswer={() =>
                        setAnswering({
                          threadId: reply.threadId,
                          replyToMessageId: message.id,
                          who: reply.author.displayName,
                        })
                      }
                    />
                  ))}
                </ol>
              ) : null}
            </li>
          ))}
        </ol>
      </section>

      {enabled ? (
        <section className="crew-card composer" aria-label="Write a message">
          {answering ? (
            <p className="crew-note" data-tone="info">
              Answering {answering.who} privately: only that family sees it.{' '}
              <button type="button" className="msg-link" onClick={() => setAnswering(null)}>
                Post to everyone instead
              </button>
            </p>
          ) : null}
          <label className="crew-meta" htmlFor={inputId}>
            {label}
          </label>
          <textarea
            id={inputId}
            className="crew-textarea"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              kind === 'team' && !answering ? `Message ${name} families` : 'Write an answer'
            }
            disabled={!canPost}
            aria-describedby={reasonId}
          />
          {kind === 'team' && !answering ? (
            <label className="msg-attach">
              <span className="crew-meta">
                <Icon name="event" size={18} /> Event
              </span>
              <select
                value={eventId}
                onChange={(e) => setEventId(e.target.value)}
                disabled={!canPost || upcoming.length === 0}
                aria-label="Attach a game"
              >
                <option value="">
                  {upcoming.length === 0 ? 'No upcoming game to attach' : 'No game attached'}
                </option>
                {upcoming.map((f) => (
                  <option key={f.id} value={f.id}>
                    {`${f.home.teamName} v ${f.away?.teamName ?? 'to be decided'} · ${when(f.scheduledStart ?? '', f.venue?.timezone)}`}
                  </option>
                ))}
              </select>
            </label>
          ) : null}
          <div className="composer-tools">
            <Button variant="secondary" disabled aria-describedby={pendingId}>
              <Icon name="sms" size={18} /> Text them
            </Button>
            <Button
              busy={post.isProcessing || open.isProcessing}
              disabled={!text || tooLong || !online || !canPost}
              aria-describedby={reasonId}
              onClick={() => void send()}
            >
              <Icon name="send" size={18} /> Send
            </Button>
          </div>
          <p className="crew-meta" id={reasonId}>
            {!canPost
              ? 'This conversation is closed to new messages.'
              : !online
                ? 'Sending needs a connection.'
                : tooLong
                  ? `A message can be up to ${maxLength} characters.`
                  : `${text.length} of ${maxLength} characters`}
          </p>
          {failure ? (
            <StateView
              variant="error"
              error={failure}
              onRetry={online ? () => void send() : undefined}
            />
          ) : null}
          <p className="crew-note">
            <ProposedTag id={pendingId} label="Pending decision" decisions={TEXT_THEM_DECISIONS} />{' '}
            Text them (an SMS to families who have not opened the app) waits for the messaging
            decisions. Messages here reach families in the app and its inbox.
          </p>
        </section>
      ) : null}
    </div>
  );
}

function ThreadRow({
  title,
  detail,
  unread,
  avatarKey,
  onOpen,
}: {
  title: string;
  detail: string;
  unread: number;
  avatarKey: string;
  onOpen: () => void;
}) {
  return (
    <button type="button" className="thread-row" onClick={onOpen}>
      <Avatar name={title} personKey={avatarKey} size={44} decorative />
      <span className="crew-row-text">
        <span className="crew-row-title">{title}</span>
        <span className="crew-meta">{detail}</span>
      </span>
      {unread > 0 ? <StatusBadge tone="info" label={`${unread} unread`} size="sm" /> : null}
      <Icon name="chevron_right" size={20} />
    </button>
  );
}

function preview(thread: MessageThread): string {
  if (thread.messageCount === 0) return 'No messages yet';
  const who = thread.lastMessageSide === thread.viewerSide ? 'You: ' : '';
  return `${who}${thread.lastMessagePreview ?? 'Message withdrawn'}`;
}

function Threads({ enabled }: { enabled: boolean }) {
  const { session } = useApp();
  const me = useApiQuery({ path: '/me', enabled: session.status === 'signed_in' });
  const entries = useApiQuery({ path: '/me/team-entries' });
  const threads = useApiQuery({
    path: '/me/message-threads',
    request: { query: { side: 'coach' } },
    refetchInterval: 20_000,
  });
  const fixtures = useApiQuery({ path: '/me/fixtures' });
  const [open, setOpen] = useState<Open | null>(null);
  const personId = me.data?.principal.personId ?? null;
  return (
    <QueryBoundary
      query={entries}
      label="your teams"
      loading={
        <SkeletonGroup label="your teams" className="crew">
          <Skeleton height={180} radius={20} />
        </SkeletonGroup>
      }
      isEmpty={(data) => captainedEntries(data, personId).length === 0}
      empty={{
        title: 'No team threads',
        description: 'Each team you coach gets one thread with its families.',
      }}
    >
      {(data) => {
        const teams = captainedEntries(data, personId);
        const all = threads.data?.items ?? [];
        if (open) {
          const thread = 'threadId' in open ? all.find((t) => t.id === open.threadId) : undefined;
          const team =
            'newTeamEntryId' in open
              ? teams.find((t) => t.teamEntry.id === open.newTeamEntryId)
              : undefined;
          if (thread || team) {
            return (
              <Conversation
                key={thread?.id ?? team?.teamEntry.id}
                thread={thread ?? null}
                team={team ?? null}
                fixtures={fixtures.data ?? []}
                enabled={enabled}
                onBack={() => setOpen(null)}
                onOpened={(threadId) => setOpen({ threadId })}
              />
            );
          }
        }
        return (
          <div className="crew-body">
            {threads.error && !threads.data ? (
              <StateView
                variant="error"
                error={threads.error}
                onRetry={() => void threads.refetch()}
              />
            ) : null}
            {teams.map((team) => {
              const mine = all.filter((t) => t.contextId === team.teamEntry.id);
              const teamThread = mine.find((t) => t.kind === 'team');
              const families = mine.filter((t) => t.kind === 'direct');
              return (
                <section
                  key={team.teamEntry.id}
                  className="crew-card"
                  aria-label={`${team.teamName} messages`}
                >
                  <h3>{team.teamName}</h3>
                  {teamThread ? (
                    <ThreadRow
                      title={`${team.teamName} · everyone`}
                      detail={preview(teamThread)}
                      unread={teamThread.unreadCount}
                      avatarKey={team.teamEntry.id}
                      onOpen={() => setOpen({ threadId: teamThread.id })}
                    />
                  ) : enabled ? (
                    <ThreadRow
                      title={`${team.teamName} · everyone`}
                      detail="No posts yet. Write to the whole team."
                      unread={0}
                      avatarKey={team.teamEntry.id}
                      onOpen={() => setOpen({ newTeamEntryId: team.teamEntry.id })}
                    />
                  ) : (
                    <p className="crew-empty">No posts to the team.</p>
                  )}
                  {families.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      title={familyLabel(thread)}
                      detail={preview(thread)}
                      unread={thread.unreadCount}
                      avatarKey={thread.family?.personId ?? thread.id}
                      onOpen={() => setOpen({ threadId: thread.id })}
                    />
                  ))}
                  {threads.data && families.length === 0 ? (
                    <p className="crew-meta">
                      No family has written yet. A parent starts a conversation from a game in the
                      app.
                    </p>
                  ) : null}
                </section>
              );
            })}
          </div>
        );
      }}
    </QueryBoundary>
  );
}

export function TeamMessagesScreen() {
  const permissions = usePermissions();
  const enabled = permissions.isCapabilityEnabled(COACH_MESSAGING) === true;
  const unread = useApiQuery({
    path: '/me/message-threads',
    request: { query: { side: 'coach' } },
    refetchInterval: 20_000,
  });
  const total = unread.data?.unreadTotal ?? 0;
  return (
    <section aria-labelledby="team-messages-title" className="crew ops-screen">
      <CrewHero
        titleId="team-messages-title"
        kicker="Coach"
        title="Messages"
        aside={total > 0 ? <StatusBadge tone="info" label={`${total} unread`} /> : undefined}
      />
      <CapabilityGate
        capability={COACH_MESSAGING}
        whenOff="notice"
        stillAvailable="Messages already written stay readable here."
      >
        <Threads enabled={enabled} />
      </CapabilityGate>
    </section>
  );
}
