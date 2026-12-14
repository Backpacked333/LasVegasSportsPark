import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type MessageContext,
  type MessageContextList,
  type MessageContextsQuery,
  type MessageThread,
  type MarkThreadReadInput,
  type MyMessageThreads,
  type MyMessageThreadsQuery,
  type OpenMessageThreadInput,
  type PostThreadMessageInput,
  type Principal,
  type ThreadEventCard,
  type ThreadMessage,
  type ThreadMessageList,
  type ThreadMessagesQuery,
  type ThreadPerson,
  type ThreadReply,
  type ThreadSide,
  type WithdrawThreadMessageInput,
} from '@sportspark/contracts';
import { json, type Db, type ThreadMessagesTable } from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  CapabilityService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { CommunicationsActions } from '../communications.actions';
import { ThreadMessagePosted, ThreadMessageWithdrawn } from '../communications.events';
import { iso, isoOrNull, organizationOf, uniqueStrings } from '../communications.shared';
import { InboxService } from '../services/inbox.service';
import { MESSAGING_POLICY, type MessagingPolicy, type MessagingRateRule } from './messaging.policy';
import { ThreadParties, type ThreadRow, type ThreadViewer } from './thread-parties';

type MessageRow = Selectable<ThreadMessagesTable>;
type Reader = Db | Trx;

const CAPABILITY = 'coach_messaging' as const;
const NOT_FOUND = 'message thread';

/**
 * Messages between a family and a coach through the park, and the team thread (SPK-COMMS-010,
 * proposed amendment PA-12; capability `coach_messaging`, DEC-108 pending; handoff M 4d, M 1i and
 * the staff "Coach · Team messages").
 *
 * - Who is on which side is decided on every call from current authority (`ThreadParties`); the
 *   request never names the coach, and nobody outside a thread learns that it exists.
 * - Opening a thread and writing a message create something new and need the capability; reading,
 *   marking read and withdrawing never do, so a conversation stays readable when messaging is
 *   turned off.
 * - Messages are append-only: `seq` is taken under the thread's row lock, the thread's counter
 *   moves with its revision, and a withdrawal is a correction row.
 * - The other side hears through the module's notice pipeline (`ThreadNotices`, from the outbox
 *   event): nothing is sent to a provider here.
 * - Length and rate limits are policy content (`MessagingPolicy`, DEC-110).
 */
@Injectable()
export class MessageThreadsService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly parties: ThreadParties,
    private readonly inbox: InboxService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(MESSAGING_POLICY) private readonly policy: MessagingPolicy,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------
  /** The caller's threads on either side, newest message first. */
  async listMine(principal: Principal, query: MyMessageThreadsQuery): Promise<MyMessageThreads> {
    const organizationId = organizationOf(principal);
    const personId = principal.personId;
    if (!personId) return { items: [], unreadTotal: 0 };
    const reader = this.uow.reader();
    const enabled = await this.capabilities.isEnabled(organizationId, CAPABILITY, reader);
    const seen = new Set<string>();
    const views: MessageThread[] = [];

    const coached = await this.parties.coachedEntries(organizationId, personId);
    if (query.side !== 'family' && coached.length > 0) {
      const rows = await reader
        .selectFrom('message_threads')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('context_type', '=', 'team_entry')
        .where('context_id', 'in', coached)
        .execute();
      const viewer: ThreadViewer = { side: 'coach', personId, actingFor: [personId] };
      for (const row of rows) {
        seen.add(row.id);
        views.push(await this.view(reader, row, viewer, enabled));
      }
    }

    if (query.side !== 'coach') {
      const subjects = await this.parties.familySubjects(principal);
      const subjectIds = new Set(subjects.map((s) => s.personId));
      // A team the caller coaches is theirs on the coach side only.
      const coachedSet = new Set(coached);
      if (subjects.length > 0) {
        const direct = await reader
          .selectFrom('message_threads')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('kind', '=', 'direct')
          .where('customer_person_id', '=', personId)
          .execute();
        for (const row of direct) {
          // A team the caller coaches is theirs on the coach side only; a thread about someone
          // they may no longer act for is no longer theirs to read (SPK-IAM-006).
          if (seen.has(row.id) || coachedSet.has(row.context_id)) continue;
          if (!row.subject_person_id || !subjectIds.has(row.subject_person_id)) continue;
          seen.add(row.id);
          views.push(
            await this.view(
              reader,
              row,
              { side: 'family', personId, actingFor: [row.subject_person_id] },
              enabled,
            ),
          );
        }
        const teamIds = uniqueStrings(subjects.flatMap((s) => s.teamEntryIds)).filter(
          (id) => !coachedSet.has(id),
        );
        if (teamIds.length > 0) {
          const teams = await reader
            .selectFrom('message_threads')
            .selectAll()
            .where('organization_id', '=', organizationId)
            .where('kind', '=', 'team')
            .where('context_type', '=', 'team_entry')
            .where('context_id', 'in', teamIds)
            .execute();
          for (const row of teams) {
            if (seen.has(row.id)) continue;
            const actingFor = subjects
              .filter((s) => s.teamEntryIds.includes(row.context_id))
              .map((s) => s.personId);
            seen.add(row.id);
            views.push(
              await this.view(reader, row, { side: 'family', personId, actingFor }, enabled),
            );
          }
        }
      }
    }

    views.sort(
      (a, b) =>
        (b.lastMessageAt ?? b.createdAt).localeCompare(a.lastMessageAt ?? a.createdAt) ||
        a.id.localeCompare(b.id),
    );
    return { items: views, unreadTotal: views.reduce((sum, v) => sum + v.unreadCount, 0) };
  }

  /**
   * Whom the caller may write to around a game or a team: one entry per team of theirs and
   * participant on its roster they may act for. Nothing is returned for a team they have no
   * participant on, so the read reveals nothing about other teams.
   */
  async contexts(principal: Principal, query: MessageContextsQuery): Promise<MessageContextList> {
    const organizationId = organizationOf(principal);
    const personId = principal.personId;
    if (!personId) return { items: [] };
    const reader = this.uow.reader();
    let entryIds: string[];
    if (query.fixtureId) {
      const fixture = await this.parties.findFixture(organizationId, query.fixtureId);
      if (!fixture) return { items: [] };
      entryIds = [fixture.homeEntryId, fixture.awayEntryId].filter(
        (id): id is string => id !== null,
      );
    } else {
      entryIds = [query.teamEntryId as string];
    }
    const subjects = await this.parties.familySubjects(principal);
    if (subjects.length === 0) return { items: [] };
    const enabled = await this.capabilities.isEnabled(organizationId, CAPABILITY, reader);
    const coached = new Set(await this.parties.coachedEntries(organizationId, personId));
    const items: MessageContext[] = [];
    for (const entryId of entryIds) {
      if (coached.has(entryId)) continue;
      const mine = subjects.filter((s) => s.teamEntryIds.includes(entryId));
      if (mine.length === 0) continue;
      const entry = await this.parties.findTeam(organizationId, entryId);
      if (!entry) continue;
      const coachIds = await this.parties.coachesOf(organizationId, entryId);
      const names = await this.parties.names(organizationId, [
        ...coachIds,
        ...mine.map((s) => s.personId),
      ]);
      const about = query.fixtureId
        ? await this.parties.cardOf(organizationId, query.fixtureId, entryId)
        : null;
      const team = await reader
        .selectFrom('message_threads')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('kind', '=', 'team')
        .where('context_type', '=', 'team_entry')
        .where('context_id', '=', entryId)
        .executeTakeFirst();
      for (const subject of mine) {
        const direct = await reader
          .selectFrom('message_threads')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('kind', '=', 'direct')
          .where('context_type', '=', 'team_entry')
          .where('context_id', '=', entryId)
          .where('customer_person_id', '=', personId)
          .where('subject_person_id', '=', subject.personId)
          .executeTakeFirst();
        items.push({
          contextType: 'team_entry',
          contextId: entryId,
          contextName: entry.teamName,
          subject: person(subject.personId, names),
          coaches: coachIds.map((id) => person(id, names)),
          directThreadId: direct?.id ?? null,
          teamThreadId: team?.id ?? null,
          about,
          canMessageCoach: enabled && coachIds.length > 0,
          maxBodyLength: this.policy.maxBodyLength,
        });
      }
    }
    return { items };
  }

  async get(principal: Principal, threadId: string): Promise<MessageThread> {
    const organizationId = organizationOf(principal);
    const reader = this.uow.reader();
    const row = await this.load(reader, organizationId, threadId);
    const viewer = await this.parties.viewerOf(principal, row);
    const enabled = await this.capabilities.isEnabled(organizationId, CAPABILITY, reader);
    return this.view(reader, row, viewer, enabled);
  }

  async messages(
    principal: Principal,
    threadId: string,
    query: ThreadMessagesQuery,
  ): Promise<ThreadMessageList> {
    const organizationId = organizationOf(principal);
    const reader = this.uow.reader();
    const thread = await this.load(reader, organizationId, threadId);
    const viewer = await this.parties.viewerOf(principal, thread);
    let q = reader
      .selectFrom('thread_messages')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('thread_id', '=', thread.id)
      .orderBy('seq')
      .limit(query.limit);
    if (query.afterSeq !== undefined) q = q.where('seq', '>', query.afterSeq);
    const rows = await q.execute();
    return {
      items: await this.toMessages(reader, thread, viewer, rows),
      lastSeq: thread.last_seq,
    };
  }

  // -------------------------------------------------------------------------------------------
  // Commands
  // -------------------------------------------------------------------------------------------
  /** The thread, created when it does not exist yet (the unique indexes make a race harmless). */
  async open(
    principal: Principal,
    input: OpenMessageThreadInput,
    correlationId: string | null,
  ): Promise<MessageThread> {
    const organizationId = organizationOf(principal);
    const personId = principal.personId;
    if (!personId) throw errors.protectedNotFound('team');
    return this.uow.run(async ({ trx }) => {
      const entry = await this.parties.findTeam(organizationId, input.contextId, trx);
      const coachIds = entry ? await this.parties.coachesOf(organizationId, entry.id, trx) : [];
      const target = {
        id: input.contextId,
        organization_id: organizationId,
        context_id: input.contextId,
      };
      if (input.kind === 'team') {
        // The team's coach opens the team thread; anyone else learns nothing about the team.
        await this.authorization.require(
          principal,
          CommunicationsActions.coachTeamMessages,
          this.parties.coachTarget(target),
        );
        if (!entry) throw errors.protectedNotFound('team');
      } else {
        const subjectPersonId = input.subjectPersonId as string;
        if (!(await this.parties.isActiveAdult(organizationId, personId, trx))) {
          throw errors.accessDenied('Only an adult may write to a coach.', {
            action: CommunicationsActions.messageCoach.id,
          });
        }
        await this.authorization.require(principal, CommunicationsActions.messageCoach, {
          type: 'participant',
          id: subjectPersonId,
          organizationId,
          subjectPersonIds: [subjectPersonId],
          protected: true,
        });
        // The participant must be on this team now; otherwise the team is not the caller's to see.
        const members = entry ? await this.parties.membersOf(organizationId, entry.id, trx) : [];
        if (!entry || !members.includes(subjectPersonId)) throw errors.protectedNotFound('team');
        if (coachIds.includes(personId)) {
          throw errors.validation('You coach this team: its families write to you.', {
            code: 'THREAD_WITH_OWN_TEAM',
          });
        }
      }
      await this.capabilities.require(organizationId, CAPABILITY, trx);

      const existing = await this.find(trx, organizationId, input, personId);
      if (existing) return this.viewAfter(trx, principal, existing);

      if (input.kind === 'direct') {
        if (coachIds.length === 0) {
          throw errors.resourceConflict('This team has no coach to write to yet.', {
            code: 'THREAD_NO_COACH',
          });
        }
        await this.assertRate(
          this.policy.threadOpenRate,
          await this.recentThreads(trx, organizationId, personId, this.policy.threadOpenRate),
        );
      }
      const id = newId();
      await trx
        .insertInto('message_threads')
        .values({
          id,
          organization_id: organizationId,
          kind: input.kind,
          context_type: input.contextType,
          context_id: input.contextId,
          customer_person_id: input.kind === 'direct' ? personId : null,
          subject_person_id: input.kind === 'direct' ? (input.subjectPersonId as string) : null,
          opened_by: json(snapshotActor(principal)),
          created_at: this.clock.now(),
        })
        .onConflict((oc) => oc.doNothing())
        .execute();
      const row = await this.find(trx, organizationId, input, personId);
      if (!row) throw errors.internal('The thread could not be opened.');
      if (row.id === id) {
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action:
            input.kind === 'team'
              ? CommunicationsActions.coachTeamMessages.id
              : CommunicationsActions.messageCoach.id,
          targetType: 'message_thread',
          targetId: id,
          afterRevision: 1,
          reason: input.reason ?? null,
          correlationId,
          details: {
            operation: 'open',
            kind: input.kind,
            contextType: input.contextType,
            contextId: input.contextId,
          },
        });
      }
      return this.viewAfter(trx, principal, row);
    });
  }

  async post(
    principal: Principal,
    threadId: string,
    input: PostThreadMessageInput,
    correlationId: string | null,
  ): Promise<ThreadMessage> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      // The row lock orders the thread's messages: `seq` has no gaps and no duplicates.
      const thread = await this.load(trx, organizationId, threadId, true);
      const viewer = await this.parties.viewerOf(principal, thread, trx);
      await this.capabilities.require(organizationId, CAPABILITY, trx);
      assertExpectedRevision(input.expectedRevision, thread.revision);

      if (thread.kind === 'team' && viewer.side !== 'coach') {
        throw errors.accessDenied(
          'Only the coach posts to the whole team. Your answer goes to the coach alone.',
          { action: CommunicationsActions.coachTeamMessages.id, code: 'TEAM_THREAD_COACH_ONLY' },
        );
      }
      if (thread.kind === 'direct' && viewer.side === 'family') {
        const members = await this.parties.membersOf(organizationId, thread.context_id, trx);
        if (!thread.subject_person_id || !members.includes(thread.subject_person_id)) {
          throw errors.resourceConflict(
            'This conversation is closed: the participant is no longer on the team.',
            { code: 'THREAD_PARTICIPANT_LEFT' },
          );
        }
        const coachIds = await this.parties.coachesOf(organizationId, thread.context_id, trx);
        if (coachIds.length === 0) {
          throw errors.resourceConflict('This team has no coach to write to yet.', {
            code: 'THREAD_NO_COACH',
          });
        }
      }
      if (input.body.length > this.policy.maxBodyLength) {
        throw errors.validation(
          `A message can be up to ${this.policy.maxBodyLength} characters long.`,
          { code: 'MESSAGE_TOO_LONG', path: 'body', maxLength: this.policy.maxBodyLength },
        );
      }
      // The rate rules count the author's messages in every thread, and the row lock above orders
      // only this thread's: one post at a time per author, so concurrent posts to different
      // threads each count what the others committed (same pattern as PaymentMethodsService.add
      // and SlotHoldsService.place). Taken after the thread row lock, never before, so no cycle.
      await this.lockAuthor(trx, organizationId, viewer.personId);
      for (const rule of this.policy.messageRates) {
        await this.assertRate(
          rule,
          await this.recentMessages(trx, organizationId, viewer.personId, rule),
        );
      }
      if (input.about) {
        const card = await this.parties.cardOf(
          organizationId,
          input.about.id,
          thread.context_id,
          trx,
        );
        if (!card) {
          throw errors.validation('The event is not one of this team’s games.', {
            code: 'THREAD_EVENT_NOT_OF_TEAM',
            path: 'about.id',
          });
        }
      }
      if (input.replyToMessageId) await this.assertReplyTarget(trx, thread, input.replyToMessageId);

      const now = this.clock.now();
      const id = newId();
      const seq = thread.last_seq + 1;
      await trx
        .insertInto('thread_messages')
        .values({
          id,
          organization_id: organizationId,
          thread_id: thread.id,
          thread_kind: thread.kind,
          seq,
          author_person_id: viewer.personId,
          author_side: viewer.side,
          body: input.body,
          about_type: input.about?.type ?? null,
          about_id: input.about?.id ?? null,
          reply_to_message_id: input.replyToMessageId ?? null,
          correlation_id: correlationId,
          created_at: now,
        })
        .execute();
      await trx
        .updateTable('message_threads')
        .set({ last_seq: seq, last_message_at: now, revision: thread.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', thread.id)
        .where('revision', '=', thread.revision)
        .execute();
      // Writing implies having read the thread up to here.
      await this.advance(trx, thread, viewer, seq, now);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action:
          viewer.side === 'coach'
            ? CommunicationsActions.coachTeamMessages.id
            : CommunicationsActions.messageCoach.id,
        targetType: 'thread_message',
        targetId: id,
        beforeRevision: thread.revision,
        afterRevision: thread.revision + 1,
        reason: input.reason ?? null,
        correlationId,
        // Never the text, nor a child's name (§4.14).
        details: {
          operation: 'post',
          threadId: thread.id,
          kind: thread.kind,
          side: viewer.side,
          seq,
          about: input.about ?? null,
          replyToMessageId: input.replyToMessageId ?? null,
        },
      });
      await this.outbox.enqueue(trx, ThreadMessagePosted, {
        organizationId,
        aggregateType: 'message_thread',
        aggregateId: thread.id,
        payload: {
          threadId: thread.id,
          messageId: id,
          kind: thread.kind,
          authorSide: viewer.side,
          authorPersonId: viewer.personId,
          seq,
          teamEntryId: thread.context_id,
        },
        correlationId,
      });
      const row = await this.loadMessage(trx, organizationId, thread.id, id);
      const [message] = await this.toMessages(trx, { ...thread, last_seq: seq }, viewer, [row]);
      return message as ThreadMessage;
    });
  }

  /** How far the caller has read. No capability: reading what exists is always allowed. */
  async markRead(
    principal: Principal,
    threadId: string,
    input: MarkThreadReadInput,
    correlationId: string | null,
  ): Promise<MessageThread> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const thread = await this.load(trx, organizationId, threadId);
      const viewer = await this.parties.viewerOf(principal, thread, trx);
      const through = Math.min(input.throughSeq, thread.last_seq);
      if (through > 0) await this.advance(trx, thread, viewer, through, this.clock.now());
      // The notices that announced these messages are read too, so the inbox badge follows.
      await this.readNotices(trx, principal, thread.id, correlationId);
      const enabled = await this.capabilities.isEnabled(organizationId, CAPABILITY, trx);
      return this.view(trx, thread, viewer, enabled);
    });
  }

  /**
   * The author takes a message back: a correction row; the message itself is never changed. No
   * capability (it creates no new commitment), so it stays possible when messaging is turned off.
   */
  async withdraw(
    principal: Principal,
    threadId: string,
    messageId: string,
    input: WithdrawThreadMessageInput,
    correlationId: string | null,
  ): Promise<ThreadMessage> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const thread = await this.load(trx, organizationId, threadId, true);
      const viewer = await this.parties.viewerOf(principal, thread, trx);
      const row = await this.loadMessage(trx, organizationId, thread.id, messageId);
      if (row.author_person_id !== viewer.personId) {
        throw errors.accessDenied('Only the person who wrote a message can withdraw it.', {
          action: 'communications.withdraw_thread_message',
        });
      }
      const already = await trx
        .selectFrom('thread_message_withdrawals')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('message_id', '=', row.id)
        .executeTakeFirst();
      if (!already) {
        const now = this.clock.now();
        const window = this.policy.withdrawWindowMinutes;
        if (
          window !== null &&
          now.getTime() - new Date(row.created_at).getTime() > window * 60_000
        ) {
          throw errors.resourceConflict(
            `A message can be withdrawn for ${window} minutes after it was written.`,
            { code: 'WITHDRAW_WINDOW_PASSED', withdrawWindowMinutes: window },
          );
        }
        await trx
          .insertInto('thread_message_withdrawals')
          .values({
            id: newId(),
            organization_id: organizationId,
            message_id: row.id,
            withdrawn_by_person_id: viewer.personId,
            withdrawn_by: json(snapshotActor(principal)),
            reason: input.reason ?? null,
            created_at: now,
          })
          .execute();
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: 'communications.withdraw_thread_message',
          targetType: 'thread_message',
          targetId: row.id,
          reason: input.reason ?? null,
          correlationId,
          details: { operation: 'withdraw', threadId: thread.id, seq: row.seq },
        });
        await this.outbox.enqueue(trx, ThreadMessageWithdrawn, {
          organizationId,
          aggregateType: 'message_thread',
          aggregateId: thread.id,
          payload: { threadId: thread.id, messageId: row.id, withdrawnByPersonId: viewer.personId },
          correlationId,
        });
      }
      const [message] = await this.toMessages(trx, thread, viewer, [row]);
      return message as ThreadMessage;
    });
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------
  private async load(
    reader: Reader,
    organizationId: string,
    threadId: string,
    lock = false,
  ): Promise<ThreadRow> {
    let q = reader
      .selectFrom('message_threads')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', threadId);
    if (lock) q = q.forUpdate();
    const row = await q.executeTakeFirst();
    if (!row) throw errors.protectedNotFound(NOT_FOUND);
    return row;
  }

  private async loadMessage(
    reader: Reader,
    organizationId: string,
    threadId: string,
    messageId: string,
  ): Promise<MessageRow> {
    const row = await reader
      .selectFrom('thread_messages')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('thread_id', '=', threadId)
      .where('id', '=', messageId)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('message');
    return row;
  }

  private async find(
    reader: Reader,
    organizationId: string,
    input: OpenMessageThreadInput,
    personId: string,
  ): Promise<ThreadRow | undefined> {
    let q = reader
      .selectFrom('message_threads')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('kind', '=', input.kind)
      .where('context_type', '=', input.contextType)
      .where('context_id', '=', input.contextId);
    if (input.kind === 'direct') {
      q = q
        .where('customer_person_id', '=', personId)
        .where('subject_person_id', '=', input.subjectPersonId as string);
    }
    return q.executeTakeFirst();
  }

  private async viewAfter(trx: Trx, principal: Principal, row: ThreadRow): Promise<MessageThread> {
    const viewer = await this.parties.viewerOf(principal, row, trx);
    return this.view(trx, row, viewer, true);
  }

  /** A reply answers a post of this team's thread, and only from a direct thread. */
  private async assertReplyTarget(trx: Trx, thread: ThreadRow, messageId: string): Promise<void> {
    const refuse = () =>
      errors.validation('A message can only answer a post of its own team.', {
        code: 'THREAD_REPLY_TARGET',
        path: 'replyToMessageId',
      });
    if (thread.kind !== 'direct') throw refuse();
    const post = await trx
      .selectFrom('thread_messages as m')
      .innerJoin('message_threads as t', (join) =>
        join.onRef('t.organization_id', '=', 'm.organization_id').onRef('t.id', '=', 'm.thread_id'),
      )
      .select(['m.id'])
      .where('m.organization_id', '=', thread.organization_id)
      .where('m.id', '=', messageId)
      .where('t.kind', '=', 'team')
      .where('t.context_type', '=', thread.context_type)
      .where('t.context_id', '=', thread.context_id)
      .executeTakeFirst();
    if (!post) throw refuse();
  }

  /** Serializes one author's posts within the organization (transaction-scoped advisory lock). */
  private async lockAuthor(trx: Trx, organizationId: string, personId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`message-author:${organizationId}:${personId}`}, 0))`.execute(
      trx,
    );
  }

  private async recentMessages(
    trx: Trx,
    organizationId: string,
    personId: string,
    rule: MessagingRateRule,
  ): Promise<Date[]> {
    const since = new Date(this.clock.now().getTime() - rule.windowSeconds * 1000);
    const rows = await trx
      .selectFrom('thread_messages')
      .select('created_at')
      .where('organization_id', '=', organizationId)
      .where('author_person_id', '=', personId)
      .where('created_at', '>', since)
      .orderBy('created_at')
      .limit(rule.limit + 1)
      .execute();
    return rows.map((r) => new Date(r.created_at));
  }

  private async recentThreads(
    trx: Trx,
    organizationId: string,
    personId: string,
    rule: MessagingRateRule,
  ): Promise<Date[]> {
    const since = new Date(this.clock.now().getTime() - rule.windowSeconds * 1000);
    const rows = await trx
      .selectFrom('message_threads')
      .select('created_at')
      .where('organization_id', '=', organizationId)
      .where('kind', '=', 'direct')
      .where('customer_person_id', '=', personId)
      .where('created_at', '>', since)
      .orderBy('created_at')
      .limit(rule.limit + 1)
      .execute();
    return rows.map((r) => new Date(r.created_at));
  }

  /** RATE_LIMITED with the wait until the oldest counted item leaves the window. */
  private async assertRate(rule: MessagingRateRule, recent: readonly Date[]): Promise<void> {
    if (recent.length < rule.limit) return;
    const oldest = recent[0] as Date;
    const wait = Math.ceil(
      (oldest.getTime() + rule.windowSeconds * 1000 - this.clock.now().getTime()) / 1000,
    );
    throw errors.rateLimited(Math.max(1, wait));
  }

  /** Moves the reader's position forward for everyone they read for; never back. */
  private async advance(
    trx: Trx,
    thread: ThreadRow,
    viewer: ThreadViewer,
    seq: number,
    now: Date,
  ): Promise<void> {
    for (const actingFor of viewer.actingFor) {
      const existing = await trx
        .selectFrom('thread_read_cursors')
        .select(['id', 'read_through_seq'])
        .where('organization_id', '=', thread.organization_id)
        .where('thread_id', '=', thread.id)
        .where('reader_person_id', '=', viewer.personId)
        .where('acting_for_person_id', '=', actingFor)
        .forUpdate()
        .executeTakeFirst();
      if (!existing) {
        await trx
          .insertInto('thread_read_cursors')
          .values({
            id: newId(),
            organization_id: thread.organization_id,
            thread_id: thread.id,
            reader_person_id: viewer.personId,
            acting_for_person_id: actingFor,
            side: viewer.side,
            read_through_seq: seq,
            read_at: now,
          })
          .execute();
      } else if (existing.read_through_seq < seq) {
        await trx
          .updateTable('thread_read_cursors')
          .set({ read_through_seq: seq, read_at: now })
          .where('id', '=', existing.id)
          .execute();
      }
    }
  }

  /** Marks the caller's delivered in-app notices about this thread read (the inbox's own command). */
  private async readNotices(
    trx: Trx,
    principal: Principal,
    threadId: string,
    correlationId: string | null,
  ): Promise<void> {
    const personId = principal.personId;
    if (!personId) return;
    const attempts = await trx
      .selectFrom('delivery_attempts as a')
      .innerJoin('notification_recipients as r', 'r.id', 'a.recipient_id')
      .innerJoin('notifications as n', 'n.id', 'a.notification_id')
      .select('a.id')
      .where('a.organization_id', '=', principal.organizationId as string)
      .where('a.channel', '=', 'in_app')
      .where('a.status', '=', 'delivered')
      .where('r.person_id', '=', personId)
      .where('n.kind', '=', 'thread_message')
      .where('n.subject_type', '=', 'message_thread')
      .where('n.subject_id', '=', threadId)
      .execute();
    for (const attempt of attempts) {
      try {
        await this.inbox.markRead(principal, attempt.id, {}, correlationId);
      } catch (error) {
        // A notice the person is no longer entitled to stays as it is; the thread is still read.
        if (!isNotFound(error)) throw error;
      }
    }
  }

  private async readPosition(
    reader: Reader,
    thread: ThreadRow,
    viewer: ThreadViewer,
  ): Promise<number> {
    const row = await reader
      .selectFrom('thread_read_cursors')
      .select((eb) => eb.fn.max('read_through_seq').as('seq'))
      .where('organization_id', '=', thread.organization_id)
      .where('thread_id', '=', thread.id)
      .where('reader_person_id', '=', viewer.personId)
      .executeTakeFirst();
    return Number(row?.seq ?? 0);
  }

  private async view(
    reader: Reader,
    row: ThreadRow,
    viewer: ThreadViewer,
    enabled: boolean,
  ): Promise<MessageThread> {
    const organizationId = row.organization_id;
    const entry = await this.parties.findTeam(organizationId, row.context_id);
    const coachIds = await this.parties.coachesOf(organizationId, row.context_id);
    const names = await this.parties.names(organizationId, [
      ...coachIds,
      ...(row.customer_person_id ? [row.customer_person_id] : []),
      ...(row.subject_person_id ? [row.subject_person_id] : []),
    ]);
    const position = await this.readPosition(reader, row, viewer);
    const unread = await reader
      .selectFrom('thread_messages')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('organization_id', '=', organizationId)
      .where('thread_id', '=', row.id)
      .where('seq', '>', position)
      .where('author_person_id', '<>', viewer.personId)
      .executeTakeFirst();
    const last = await reader
      .selectFrom('thread_messages as m')
      .leftJoin('thread_message_withdrawals as w', (join) =>
        join
          .onRef('w.organization_id', '=', 'm.organization_id')
          .onRef('w.message_id', '=', 'm.id'),
      )
      .select(['m.body', 'm.author_side', 'w.id as withdrawal_id'])
      .where('m.organization_id', '=', organizationId)
      .where('m.thread_id', '=', row.id)
      .orderBy('m.seq', 'desc')
      .limit(1)
      .executeTakeFirst();
    let canPost = enabled && (row.kind === 'direct' || viewer.side === 'coach');
    if (canPost && row.kind === 'direct' && viewer.side === 'family') {
      const members = await this.parties.membersOf(organizationId, row.context_id);
      canPost =
        coachIds.length > 0 &&
        row.subject_person_id !== null &&
        members.includes(row.subject_person_id);
    }
    return {
      id: row.id,
      kind: row.kind,
      contextType: row.context_type,
      contextId: row.context_id,
      contextName: entry?.teamName ?? 'Team',
      viewerSide: viewer.side,
      family: row.customer_person_id ? person(row.customer_person_id, names) : null,
      subject: row.subject_person_id ? person(row.subject_person_id, names) : null,
      coaches: coachIds.map((id) => person(id, names)),
      messageCount: row.last_seq,
      lastMessageAt: isoOrNull(row.last_message_at),
      lastMessagePreview:
        last && !last.withdrawal_id ? last.body.slice(0, this.policy.previewLength) : null,
      lastMessageSide: last?.author_side ?? null,
      unreadCount: Number(unread?.count ?? 0),
      canPost,
      maxBodyLength: this.policy.maxBodyLength,
      revision: row.revision,
      createdAt: iso(row.created_at),
    };
  }

  private async toMessages(
    reader: Reader,
    thread: ThreadRow,
    viewer: ThreadViewer,
    rows: readonly MessageRow[],
  ): Promise<ThreadMessage[]> {
    if (rows.length === 0) return [];
    const organizationId = thread.organization_id;
    const ids = rows.map((r) => r.id);

    // The private answers under team posts: a coach sees every family's, a family its own.
    type ReplyRow = MessageRow & {
      customer_person_id: string | null;
      subject_person_id: string | null;
    };
    let replies: ReplyRow[] = [];
    if (thread.kind === 'team') {
      let q = reader
        .selectFrom('thread_messages as m')
        .innerJoin('message_threads as t', (join) =>
          join
            .onRef('t.organization_id', '=', 'm.organization_id')
            .onRef('t.id', '=', 'm.thread_id'),
        )
        .selectAll('m')
        .select(['t.customer_person_id', 't.subject_person_id'])
        .where('m.organization_id', '=', organizationId)
        .where('m.reply_to_message_id', 'in', ids)
        .where('t.kind', '=', 'direct')
        .where('t.context_id', '=', thread.context_id)
        .orderBy('m.created_at')
        .orderBy('m.id');
      if (viewer.side === 'family') q = q.where('t.customer_person_id', '=', viewer.personId);
      replies = (await q.execute()) as ReplyRow[];
    }

    const withdrawals = await reader
      .selectFrom('thread_message_withdrawals')
      .select(['message_id', 'created_at'])
      .where('organization_id', '=', organizationId)
      .where('message_id', 'in', [...ids, ...replies.map((r) => r.id)])
      .execute();
    const withdrawnAt = new Map(withdrawals.map((w) => [w.message_id, w.created_at]));

    const cursors = await reader
      .selectFrom('thread_read_cursors')
      .select(['side', 'acting_for_person_id', 'read_through_seq'])
      .where('organization_id', '=', organizationId)
      .where('thread_id', '=', thread.id)
      .execute();
    const through = (side: ThreadSide): number =>
      cursors
        .filter((c) => c.side === side)
        .reduce((max, c) => Math.max(max, c.read_through_seq), 0);
    const participants =
      thread.kind === 'team' && viewer.side === 'coach'
        ? await this.parties.participantsOf(organizationId, thread.context_id)
        : [];

    // Team posts answered from a direct thread: the post's start, for "in reply to".
    const replyTargets = uniqueStrings(
      rows.map((r) => r.reply_to_message_id).filter((id): id is string => id !== null),
    );
    const targets =
      replyTargets.length > 0
        ? await reader
            .selectFrom('thread_messages as m')
            .leftJoin('thread_message_withdrawals as w', (join) =>
              join
                .onRef('w.organization_id', '=', 'm.organization_id')
                .onRef('w.message_id', '=', 'm.id'),
            )
            .select(['m.id', 'm.thread_id', 'm.body', 'w.id as withdrawal_id'])
            .where('m.organization_id', '=', organizationId)
            .where('m.id', 'in', replyTargets)
            .execute()
        : [];
    const targetOf = new Map(targets.map((t) => [t.id, t]));

    const names = await this.parties.names(organizationId, [
      ...rows.map((r) => r.author_person_id),
      ...replies.map((r) => r.author_person_id),
      ...replies.map((r) => r.subject_person_id).filter((id): id is string => id !== null),
    ]);
    const cards = new Map<string, ThreadEventCard | null>();
    for (const row of rows) {
      if (row.about_type !== 'fixture' || !row.about_id || cards.has(row.about_id)) continue;
      cards.set(row.about_id, await this.parties.cardOf(organizationId, row.about_id, null));
    }

    return rows.map((row) => {
      const withdrawn = withdrawnAt.get(row.id);
      const target = row.reply_to_message_id ? targetOf.get(row.reply_to_message_id) : undefined;
      const post = thread.kind === 'team';
      const forCoach = post && viewer.side === 'coach';
      return {
        id: row.id,
        threadId: row.thread_id,
        seq: row.seq,
        authorSide: row.author_side,
        author: person(row.author_person_id, names),
        mine: row.author_person_id === viewer.personId,
        body: withdrawn ? null : row.body,
        withdrawn: withdrawn !== undefined,
        withdrawnAt: withdrawn ? iso(withdrawn) : null,
        about: row.about_id ? (cards.get(row.about_id) ?? null) : null,
        replyTo: target
          ? {
              messageId: target.id,
              threadId: target.thread_id,
              preview: target.withdrawal_id
                ? null
                : target.body.slice(0, this.policy.previewLength),
            }
          : null,
        readByOtherSide:
          !post && row.author_side === viewer.side
            ? through(viewer.side === 'coach' ? 'family' : 'coach') >= row.seq
            : null,
        readCount: forCoach
          ? participants.filter((p) =>
              cursors.some(
                (c) =>
                  c.side === 'family' &&
                  c.acting_for_person_id === p &&
                  c.read_through_seq >= row.seq,
              ),
            ).length
          : null,
        audienceCount: forCoach ? participants.length : null,
        replies: replies
          .filter((reply) => reply.reply_to_message_id === row.id)
          .map((reply): ThreadReply => ({
            id: reply.id,
            threadId: reply.thread_id,
            author: person(reply.author_person_id, names),
            subject: reply.subject_person_id ? person(reply.subject_person_id, names) : null,
            authorSide: reply.author_side,
            mine: reply.author_person_id === viewer.personId,
            body: withdrawnAt.has(reply.id) ? null : reply.body,
            withdrawn: withdrawnAt.has(reply.id),
            createdAt: iso(reply.created_at),
          })),
        createdAt: iso(row.created_at),
      };
    });
  }
}

function person(personId: string, names: ReadonlyMap<string, string>): ThreadPerson {
  return { personId, displayName: names.get(personId) ?? 'Someone' };
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'NOT_FOUND'
  );
}
