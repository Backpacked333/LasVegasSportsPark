import { z } from '../zod';
import { Revision } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';
import { CommunicationsRequestText } from './communications';
import { FixtureStatusSchema } from './competition';

/**
 * Messages between a family and a coach through the park, and the team thread (SPK-COMMS-010,
 * proposed amendment PA-12; capability `coach_messaging`, DEC-108). Proposed. Handoff screens
 * M 4d "Message the coach", M 1i "Team chat" and the staff "Coach · Team messages".
 *
 * - A `direct` thread is one adult customer writing for one participant (themselves, or a child
 *   they hold `receive_messages` over) with whoever coaches that participant's team now. The coach
 *   side is never a stored person: it is the team's captain and co-captains at the clock.
 * - A `team` thread holds the coach's posts to every family of the team. A family's answer to a
 *   post is a message in its own direct thread (`replyToMessageId`), so only the coach sees it.
 * - No response of this file carries an email address, a phone number or any other contact detail
 *   of either side: people are named, nothing more (§4.14).
 * - Messages are append-only. Withdrawing one adds a correction; participants stop seeing its text.
 */

const { multiLine, withRequestMeta } = CommunicationsRequestText;
const TAG = 'Communications';

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------
export const MessageThreadKindSchema = z.enum(['direct', 'team']).openapi('MessageThreadKind');
export type MessageThreadKind = z.infer<typeof MessageThreadKindSchema>;

/** What a thread belongs to. A team entry today; a class or camp is not built (PA-12 "Limits"). */
export const ThreadContextTypeSchema = z.enum(['team_entry']).openapi('ThreadContextType');
export type ThreadContextType = z.infer<typeof ThreadContextTypeSchema>;

/** Which side of a thread a person is on: the family, or the coaches of the team. */
export const ThreadSideSchema = z.enum(['family', 'coach']).openapi('ThreadSide');
export type ThreadSide = z.infer<typeof ThreadSideSchema>;

/**
 * The ceiling of a message's length in any organization. The limit people meet is policy content
 * (`MessagingPolicy.maxBodyLength`, DEC-110) and is reported on each thread as `maxBodyLength`.
 */
export const THREAD_MESSAGE_BODY_CEILING = 4000;

/** A person as the other side sees them: a name, never a contact detail. */
export const ThreadPersonSchema = z
  .object({ personId: z.uuid(), displayName: z.string() })
  .openapi('ThreadPerson');
export type ThreadPerson = z.infer<typeof ThreadPersonSchema>;

/** The event a message is about, as a request names it. */
export const ThreadEventRefSchema = z
  .object({ type: z.enum(['fixture']), id: z.uuid() })
  .openapi('ThreadEventRef');
export type ThreadEventRef = z.infer<typeof ThreadEventRefSchema>;

/**
 * The event card of a message, read from the game as it stands now (a canceled game reads
 * canceled). Times are instants; `timezone` is the facility's zone (SPK-SCHED-008), null when the
 * game's division names no facility.
 */
export const ThreadEventCardSchema = z
  .object({
    type: z.enum(['fixture']),
    id: z.uuid(),
    title: z.string(),
    status: FixtureStatusSchema,
    scheduledStart: Instant.nullable(),
    scheduledEnd: Instant.nullable(),
    timezone: z.string().nullable(),
  })
  .openapi('ThreadEventCard');
export type ThreadEventCard = z.infer<typeof ThreadEventCardSchema>;

// ---------------------------------------------------------------------------------------------
// Threads
// ---------------------------------------------------------------------------------------------
export const MessageThreadSchema = z
  .object({
    id: z.uuid(),
    kind: MessageThreadKindSchema,
    contextType: ThreadContextTypeSchema,
    contextId: z.uuid(),
    /** The team's name. */
    contextName: z.string(),
    /** The side the reader is on in this thread. */
    viewerSide: ThreadSideSchema,
    /** Direct threads: the adult who writes. Null on a team thread. */
    family: ThreadPersonSchema.nullable(),
    /** Direct threads: the participant the thread is about. Null on a team thread. */
    subject: ThreadPersonSchema.nullable(),
    /** Who coaches the team now (captain and co-captains at the clock). */
    coaches: z.array(ThreadPersonSchema),
    messageCount: z.number().int().min(0),
    lastMessageAt: Instant.nullable(),
    /** The start of the latest message the reader may see; null when none or it was withdrawn. */
    lastMessagePreview: z.string().nullable(),
    lastMessageSide: ThreadSideSchema.nullable(),
    /** Messages after the reader's read position that someone else wrote. */
    unreadCount: z.number().int().min(0),
    /**
     * Whether the reader may write here now: messaging is turned on, and the thread is direct or
     * the reader coaches the team (only coaches post to a team thread).
     */
    canPost: z.boolean(),
    /** The longest message the organization accepts (policy content, DEC-110). */
    maxBodyLength: z.number().int().min(1),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('MessageThread');
export type MessageThread = z.infer<typeof MessageThreadSchema>;

export const MyMessageThreadsQuery = z
  .object({ side: ThreadSideSchema.optional() })
  .openapi('MyMessageThreadsQuery');
export type MyMessageThreadsQuery = z.infer<typeof MyMessageThreadsQuery>;

export const MyMessageThreadsSchema = z
  .object({
    items: z.array(MessageThreadSchema),
    /** The sum of the listed threads' unread counts. */
    unreadTotal: z.number().int().min(0),
  })
  .openapi('MyMessageThreads');
export type MyMessageThreads = z.infer<typeof MyMessageThreadsSchema>;

/**
 * Whom the reader may write to around a game or a team (M 4d opens from a game): one entry per
 * team of theirs and participant they may act for on its roster, with the coaches' names, the
 * threads that exist already and the game's card.
 */
export const MessageContextSchema = z
  .object({
    contextType: ThreadContextTypeSchema,
    contextId: z.uuid(),
    contextName: z.string(),
    subject: ThreadPersonSchema,
    coaches: z.array(ThreadPersonSchema),
    directThreadId: z.uuid().nullable(),
    teamThreadId: z.uuid().nullable(),
    /** The game the question named, when it named one. */
    about: ThreadEventCardSchema.nullable(),
    /** Messaging is turned on and the team has a coach to write to. */
    canMessageCoach: z.boolean(),
    maxBodyLength: z.number().int().min(1),
  })
  .openapi('MessageContext');
export type MessageContext = z.infer<typeof MessageContextSchema>;

export const MessageContextsQuery = z
  .object({ fixtureId: z.uuid().optional(), teamEntryId: z.uuid().optional() })
  .refine((q) => (q.fixtureId === undefined) !== (q.teamEntryId === undefined), {
    message: 'Name exactly one of fixtureId and teamEntryId.',
  })
  .openapi('MessageContextsQuery');
export type MessageContextsQuery = z.infer<typeof MessageContextsQuery>;

export const MessageContextListSchema = z
  .object({ items: z.array(MessageContextSchema) })
  .openapi('MessageContextList');
export type MessageContextList = z.infer<typeof MessageContextListSchema>;

// ---------------------------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------------------------
/** A family's private answer to a team post, as the coach (or that family) sees it under the post. */
export const ThreadReplySchema = z
  .object({
    id: z.uuid(),
    /** The direct thread the answer lives in. */
    threadId: z.uuid(),
    author: ThreadPersonSchema,
    /** The participant the family writes for. */
    subject: ThreadPersonSchema.nullable(),
    authorSide: ThreadSideSchema,
    mine: z.boolean(),
    body: z.string().nullable(),
    withdrawn: z.boolean(),
    createdAt: Instant,
  })
  .openapi('ThreadReply');
export type ThreadReply = z.infer<typeof ThreadReplySchema>;

export const ThreadMessageSchema = z
  .object({
    id: z.uuid(),
    threadId: z.uuid(),
    seq: z.number().int().min(1),
    authorSide: ThreadSideSchema,
    author: ThreadPersonSchema,
    /** The reader wrote it. */
    mine: z.boolean(),
    /** Null once withdrawn: participants no longer see the text. */
    body: z.string().nullable(),
    withdrawn: z.boolean(),
    withdrawnAt: Instant.nullable(),
    about: ThreadEventCardSchema.nullable(),
    /** The team post this message answers (a direct thread's message only). */
    replyTo: z
      .object({ messageId: z.uuid(), threadId: z.uuid(), preview: z.string().nullable() })
      .nullable(),
    /**
     * A direct thread, messages of the reader's own side: the other side has read it. Null on a
     * team thread and on the other side's messages.
     */
    readByOtherSide: z.boolean().nullable(),
    /**
     * A team post, for a coach: the participants for whom someone has read it, of the team's
     * roster now ("Read by 7 of 9"). Null otherwise.
     */
    readCount: z.number().int().min(0).nullable(),
    audienceCount: z.number().int().min(0).nullable(),
    /**
     * A team post: the private answers to it the reader may see (a coach: every family's, each "to
     * you only"; a family: its own). Empty on a direct thread.
     */
    replies: z.array(ThreadReplySchema),
    createdAt: Instant,
  })
  .openapi('ThreadMessage');
export type ThreadMessage = z.infer<typeof ThreadMessageSchema>;

export const ThreadMessagesQuery = z
  .object({
    /** Messages after this position (the last `seq` the reader holds). */
    afterSeq: z.coerce.number().int().min(0).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .openapi('ThreadMessagesQuery');
export type ThreadMessagesQuery = z.infer<typeof ThreadMessagesQuery>;

export const ThreadMessageListSchema = z
  .object({
    items: z.array(ThreadMessageSchema),
    /** The thread's last position, so a reader knows whether more follow. */
    lastSeq: z.number().int().min(0),
  })
  .openapi('ThreadMessageList');
export type ThreadMessageList = z.infer<typeof ThreadMessageListSchema>;

// ---------------------------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------------------------
/**
 * POST /message-threads: the thread, created when it does not exist yet. A `direct` thread names
 * the participant; the adult is the caller and the coach side is derived from the team, never
 * from the request. A `team` thread is opened by a coach of the team.
 */
export const OpenMessageThreadBody = withRequestMeta({
  kind: MessageThreadKindSchema,
  contextType: ThreadContextTypeSchema,
  contextId: z.uuid(),
  subjectPersonId: z.uuid().optional(),
})
  .refine((b) => (b.kind === 'direct') === (b.subjectPersonId !== undefined), {
    message: 'A direct thread names the participant it is about; a team thread names none.',
    path: ['subjectPersonId'],
  })
  .openapi('OpenMessageThreadRequest');
export type OpenMessageThreadInput = z.infer<typeof OpenMessageThreadBody>;

const MessageBody = multiLine(z.string().trim().min(1).max(THREAD_MESSAGE_BODY_CEILING));

export const PostThreadMessageBody = withRequestMeta({
  body: MessageBody,
  /** The event the message is about: its card is shown with it. */
  about: ThreadEventRefSchema.optional(),
  /** A team post this message answers; the answer stays between the family and the coach. */
  replyToMessageId: z.uuid().optional(),
}).openapi('PostThreadMessageRequest');
export type PostThreadMessageInput = z.infer<typeof PostThreadMessageBody>;

export const MarkThreadReadBody = withRequestMeta({
  throughSeq: z.number().int().min(1),
}).openapi('MarkThreadReadRequest');
export type MarkThreadReadInput = z.infer<typeof MarkThreadReadBody>;

export const WithdrawThreadMessageBody = withRequestMeta({}).openapi(
  'WithdrawThreadMessageRequest',
);
export type WithdrawThreadMessageInput = z.infer<typeof WithdrawThreadMessageBody>;

// ---------------------------------------------------------------------------------------------
// Safeguarding review (named staff roles; every read audited)
// ---------------------------------------------------------------------------------------------
/**
 * POST /message-thread-reviews: a safeguarding reader opens the threads of one team, optionally
 * only those about one participant, and says why. Each thread read is one audit record.
 */
export const ReviewMessageThreadsBody = z
  .object({
    contextType: ThreadContextTypeSchema,
    contextId: z.uuid(),
    subjectPersonId: z.uuid().optional(),
    reason: multiLine(z.string().trim().min(10).max(2000)),
  })
  .openapi('ReviewMessageThreadsRequest');
export type ReviewMessageThreadsInput = z.infer<typeof ReviewMessageThreadsBody>;

export const ReviewedMessageSchema = z
  .object({
    id: z.uuid(),
    seq: z.number().int().min(1),
    authorSide: ThreadSideSchema,
    author: ThreadPersonSchema,
    /** The text as written, also when it was withdrawn. */
    body: z.string(),
    about: ThreadEventRefSchema.nullable(),
    replyToMessageId: z.uuid().nullable(),
    withdrawal: z
      .object({ at: Instant, by: ThreadPersonSchema, reason: z.string().nullable() })
      .nullable(),
    createdAt: Instant,
  })
  .openapi('ReviewedMessage');

export const ReviewedThreadSchema = z
  .object({
    id: z.uuid(),
    kind: MessageThreadKindSchema,
    contextType: ThreadContextTypeSchema,
    contextId: z.uuid(),
    contextName: z.string(),
    family: ThreadPersonSchema.nullable(),
    subject: ThreadPersonSchema.nullable(),
    messages: z.array(ReviewedMessageSchema),
    createdAt: Instant,
  })
  .openapi('ReviewedThread');

export const MessageThreadReviewSchema = z
  .object({ threads: z.array(ReviewedThreadSchema), reviewedAt: Instant })
  .openapi('MessageThreadReview');
export type MessageThreadReview = z.infer<typeof MessageThreadReviewSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
export const ThreadMessageParams = z.object({ id: z.uuid(), messageId: z.uuid() });
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const idempotencyHeader = z.object({ 'Idempotency-Key': z.string().min(8).max(128) });
const PROPOSED = 'SPK-COMMS-010, proposed';

function paramsOf(path: string) {
  if (path.includes('{messageId}')) return ThreadMessageParams;
  if (path.includes('{id}')) return IdParams;
  return undefined;
}

function command(
  path: string,
  summary: string,
  body: z.ZodType,
  response: z.ZodType,
  status = 200,
  /** False for the commands that create no new commitment: they stay available while off. */
  gated = true,
) {
  openApiRegistry.registerPath({
    method: 'post',
    path,
    summary: `${summary} (${PROPOSED})`,
    description: `Implements SPK-COMMS-010 (proposed amendment PA-12, DEC-108 pending). Requires an Idempotency-Key header (§4.9). ${
      gated
        ? 'Refused with ACCESS_DENIED `CAPABILITY_DISABLED` while the organization has not turned messages with coaches on.'
        : 'It creates no new message, so it stays available while messages with coaches are turned off.'
    } A thread the caller is not part of answers NOT_FOUND (§4.10).`,
    tags: [TAG],
    request: {
      params: paramsOf(path),
      headers: idempotencyHeader,
      body: { content: { 'application/json': { schema: body } } },
    },
    responses: {
      [status]: ok('Command outcome', response),
      400: err('Validation failed'),
      403: err('Access denied, or the capability is turned off'),
      404: err('Not found or not visible'),
      409: err('Conflict (RESOURCE_CONFLICT, STALE_REVISION, IDEMPOTENCY_*)'),
      429: err('Too many messages in the window (RATE_LIMITED)'),
    },
  });
}

function query(path: string, summary: string, response: z.ZodType, request?: z.ZodType) {
  openApiRegistry.registerPath({
    method: 'get',
    path,
    summary: `${summary} (${PROPOSED})`,
    description:
      'Implements SPK-COMMS-010 (proposed amendment PA-12, DEC-108 pending). A read: available whether or not messages with coaches are turned on. Names only, never a contact detail. A thread the caller is not part of answers NOT_FOUND (§4.10).',
    tags: [TAG],
    request: {
      params: paramsOf(path),
      ...(request ? { query: request as z.ZodObject } : {}),
    },
    responses: {
      200: ok('Result', response),
      400: err('Validation failed'),
      403: err('Access denied'),
      404: err('Not found or not visible'),
    },
  });
}

query(
  '/me/message-threads',
  'The threads the caller is part of, as a family or as a coach, with unread counts',
  MyMessageThreadsSchema,
  MyMessageThreadsQuery,
);
query(
  '/message-contexts',
  'Whom the caller may write to around a game or a team: the coaches, the participant and the threads that exist',
  MessageContextListSchema,
  MessageContextsQuery,
);
command(
  '/message-threads',
  'Open the direct thread with a team’s coaches for a participant, or the team thread as its coach',
  OpenMessageThreadBody,
  MessageThreadSchema,
);
query('/message-threads/{id}', 'One thread, as the caller sees it', MessageThreadSchema);
query(
  '/message-threads/{id}/messages',
  'The messages of a thread in order, withdrawn ones without their text',
  ThreadMessageListSchema,
  ThreadMessagesQuery,
);
command(
  '/message-threads/{id}/messages',
  'Write a message: a family or a coach in a direct thread, a coach in the team thread',
  PostThreadMessageBody,
  ThreadMessageSchema,
  201,
);
command(
  '/message-threads/{id}/read',
  'Record how far the caller has read a thread',
  MarkThreadReadBody,
  MessageThreadSchema,
  200,
  false,
);
command(
  '/message-threads/{id}/messages/{messageId}/withdraw',
  'Withdraw a message one wrote: a correction is added and participants stop seeing its text',
  WithdrawThreadMessageBody,
  ThreadMessageSchema,
  200,
  false,
);
command(
  '/message-thread-reviews',
  'Safeguarding review: read the threads of a team with their original text; every read is audited',
  ReviewMessageThreadsBody,
  MessageThreadReviewSchema,
  200,
  false,
);
