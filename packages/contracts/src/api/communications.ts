import { z } from '../zod';
import { CommandMetaSchema, Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { StaffRole } from '../principal';
import { Instant } from '../time';

/**
 * Communications module API contract (specification §3.18 SPK-COMMS-001..008, §4.4
 * Communications, §4.5 "Messages must represent actual delivery states", SPK-UX-003/006).
 * Organization context always comes from the authenticated principal.
 */

// ---------------------------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------------------------
/** SPK-COMMS-002 triggers plus staff broadcasts (SPK-COMMS-006). */
export const NotificationKindSchema = z
  .enum([
    'registration_outcome',
    'team_invitation',
    'placement',
    'waitlist_offer',
    'schedule_published',
    'schedule_changed',
    'cancellation',
    'payment_attention',
    'assignment_offer',
    'result_published',
    'renewal_opportunity',
    'youth_feedback',
    'staff_broadcast',
    // SPK-CAP-001 "request availability, remind" (COM-06, migration 1007)
    'availability_request',
    'activity_reminder',
    // SPK-RESULT-001: league staff remind captains of a missing result (migration 1012)
    'result_reminder',
    // SPK-COMP-006: a place offered to a waiting team, and the team's waiting state (migration 1014)
    'team_place_offer',
    'team_waiting_list',
    // S 4d (SPK-DISC-001, SPK-COMMS-002): a child's guardians hear about an injury report (migration 1072)
    'injury_report',
    // SPK-COMMS-010 (proposed amendment PA-12): a new message in a thread with a coach (migration 1074)
    'thread_message',
  ])
  .openapi('NotificationKind');
export type NotificationKindValue = z.infer<typeof NotificationKindSchema>;

/** SPK-COMMS-007: essential operational communications and promotional messages are separate. */
export const NotificationCategorySchema = z
  .enum(['operational', 'promotional'])
  .openapi('NotificationCategory');
export type NotificationCategoryValue = z.infer<typeof NotificationCategorySchema>;

export const NotificationStatusSchema = z
  .enum(['composed', 'queued', 'dispatched', 'suppressed'])
  .openapi('NotificationStatus');
export type NotificationStatusValue = z.infer<typeof NotificationStatusSchema>;
export const SuppressionReasonSchema = z
  .enum(['obsolete', 'no_recipients', 'authority_revoked'])
  .openapi('SuppressionReason');
export const RecipientBasisSchema = z
  .enum(['self', 'receive_messages', 'staff_role', 'team_member', 'explicit'])
  .openapi('RecipientBasis');
export type RecipientBasisValue = z.infer<typeof RecipientBasisSchema>;
export const RecipientStatusSchema = z
  .enum(['pending', 'authorized', 'revoked'])
  .openapi('RecipientStatus');
export const DeliveryChannelSchema = z
  .enum(['in_app', 'push', 'email', 'sms'])
  .openapi('DeliveryChannel');
export type DeliveryChannelValue = z.infer<typeof DeliveryChannelSchema>;
/** SPK-COMMS-004: the exact states the platform can tell apart. */
export const DeliveryStatusSchema = z
  .enum(['queued', 'provider_accepted', 'delivered', 'failed', 'unknown', 'read', 'acknowledged'])
  .openapi('DeliveryStatus');
export type DeliveryStatusValue = z.infer<typeof DeliveryStatusSchema>;
/**
 * Why an attempt failed. CHANNEL_DISABLED (R4-COMMS-AUTOMATION-05, SPK-COMMS-007): the person
 * switched the channel off for the notice's category before the attempt was handed over, so it
 * never was.
 */
export const DeliveryFailureCodeSchema = z
  .enum([
    'RECIPIENT_REVOKED',
    'NO_ADDRESS',
    'PROVIDER_REJECTED',
    'PROVIDER_ERROR',
    'SUPERSEDED',
    'CHANNEL_DISABLED',
  ])
  .openapi('DeliveryFailureCode');
export type DeliveryFailureCodeValue = z.infer<typeof DeliveryFailureCodeSchema>;
export const AcknowledgmentViaSchema = DeliveryChannelSchema;

// ---------------------------------------------------------------------------------------------
// Request text (R2-TENANCY-INPUT-04, §4.10). PostgreSQL `text` and `jsonb` cannot hold U+0000, so
// a request carrying one failed at the insert and answered 500 INTERNAL_ERROR. The free text of
// every communications request is checked here and refused as 400 VALIDATION_FAILED naming the
// field. Single-line text (titles, labels, identifiers, tokens) refuses every C0 control
// character (U+0000..U+001F) and DEL (U+007F); multi-line text (bodies, reasons, notes) keeps tab,
// line feed and carriage return. The shared command metadata (`reason`, `policyReferences`) and
// provider receipts are checked for U+0000 only: their other characters are the kernel's and the
// provider's to judge, and a NUL is the one that can never be stored. Text other modules compose
// from in-process (`ModuleComposeNotificationBody`) is not checked: it is text they already store.
// ---------------------------------------------------------------------------------------------
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const DEL = 0x7f;

function hasControlCharacter(value: string, multiLine: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code === DEL) return true;
    if (code >= 0x20) continue;
    if (multiLine && (code === TAB || code === LINE_FEED || code === CARRIAGE_RETURN)) continue;
    return true;
  }
  return false;
}

const hasNul = (value: string): boolean => value.includes('\u0000');

/** Single-line request text: no C0 control character, no DEL. */
const singleLine = (schema: z.ZodString) =>
  schema.refine((value) => !hasControlCharacter(value, false), {
    message: 'Must not contain control characters (U+0000 to U+001F, U+007F).',
  });
/** Multi-line request text: tab, line feed and carriage return are allowed, other controls are not. */
const multiLine = (schema: z.ZodString) =>
  schema.refine((value) => !hasControlCharacter(value, true), {
    message:
      'Must not contain control characters other than tab, line feed and carriage return (U+0000 to U+001F, U+007F).',
  });
const NO_NUL = { message: 'Must not contain the NUL character (U+0000).' };
const noNul = (schema: z.ZodString) => schema.refine((value) => !hasNul(value), NO_NUL);

/** True when any string or object key in `value`, at any depth, holds U+0000 (iterative: no deep recursion). */
function containsNul(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length > 0) {
    const next = pending.pop();
    if (typeof next === 'string') {
      if (hasNul(next)) return true;
    } else if (Array.isArray(next)) {
      pending.push(...(next as unknown[]));
    } else if (typeof next === 'object' && next !== null) {
      for (const [key, inner] of Object.entries(next)) {
        if (hasNul(key)) return true;
        pending.push(inner);
      }
    }
  }
  return false;
}

const TitleText = z.string().trim().min(1).max(200);
const BodyText = z.string().trim().min(1).max(4000);
const Title = singleLine(TitleText);
const Body = multiLine(BodyText);
const Reason = multiLine(z.string().trim().min(1).max(2000));
const Label = singleLine(z.string().trim().min(1).max(100));
const Note = multiLine(z.string().trim().min(1).max(2000));

/** The shared command metadata with U+0000 refused in its text (see "Request text" above). */
const RequestMeta = {
  reason: noNul(CommandMetaSchema.shape.reason.unwrap()).optional(),
  policyReferences: CommandMetaSchema.shape.policyReferences
    .unwrap()
    .superRefine((references, ctx) => {
      references.forEach((reference, index) => {
        if (hasNul(reference)) ctx.addIssue({ code: 'custom', path: [index], ...NO_NUL });
      });
    })
    .optional(),
};

/** `withCommandMeta` for communications requests: the metadata's text is checked for U+0000. */
function withRequestMeta<T extends z.ZodRawShape>(shape: T) {
  return withCommandMeta(shape).extend(RequestMeta);
}

/**
 * The request-text checks above, for this module's other contract file
 * (`communications-sequences.ts`, SPK-COMMS-009): one definition of what request text may hold.
 */
export const CommunicationsRequestText = { singleLine, multiLine, withRequestMeta };

/** Practical details shown old/new on schedule notices (SPK-COMMS-005); shape owned by the source module. */
export const PracticalDetailsSchema = z.record(z.string(), z.unknown()).openapi('PracticalDetails');
export type PracticalDetails = z.infer<typeof PracticalDetailsSchema>;
/** Request details: no string or key at any depth holds U+0000, which `jsonb` cannot store. */
const PracticalDetailsRequest = PracticalDetailsSchema.refine((details) => !containsNul(details), {
  message: 'Must not contain the NUL character (U+0000) in any key or value.',
});

const SubjectType = z.string().trim().min(1).max(100);
const SubjectId = z.string().trim().min(1).max(200);
export const NotificationSubjectSchema = z
  .object({ type: singleLine(SubjectType), id: singleLine(SubjectId) })
  .openapi('NotificationSubject');
export type NotificationSubject = z.infer<typeof NotificationSubjectSchema>;
/** The subject as in-process composition gives it (unchecked text, see "Request text"). */
const ModuleNotificationSubject = z.object({ type: SubjectType, id: SubjectId });

/**
 * How recipients are resolved — always from CURRENT permissions (SPK-COMMS-003): holders of
 * `receive_messages` over each subject person (plus active adult subjects themselves), staff
 * currently holding a role (optionally within one facility), members of team entries (and the
 * guardians of child members), and explicit person ids.
 */
export const AudienceSchema = z
  .object({
    subjectPersonIds: z.array(z.uuid()).max(500).default([]),
    staffRoles: z.array(StaffRole).max(20).default([]),
    facilityId: z.uuid().nullable().default(null),
    teamEntryIds: z.array(z.uuid()).max(100).default([]),
    personIds: z.array(z.uuid()).max(500).default([]),
  })
  .refine(
    (a) =>
      a.subjectPersonIds.length + a.staffRoles.length + a.teamEntryIds.length + a.personIds.length >
      0,
    {
      message:
        'An audience must name at least one subject person, staff role, team entry or person.',
    },
  )
  .openapi('Audience');
export type Audience = z.infer<typeof AudienceSchema>;
export type AudienceInput = z.input<typeof AudienceSchema>;

// ---------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------
export const NotificationSchema = z
  .object({
    id: z.uuid(),
    kind: NotificationKindSchema,
    category: NotificationCategorySchema,
    status: NotificationStatusSchema,
    suppressionReason: SuppressionReasonSchema.nullable(),
    facilityId: z.uuid().nullable(),
    subject: NotificationSubjectSchema.nullable(),
    audience: AudienceSchema,
    title: z.string(),
    body: z.string(),
    detailsBefore: PracticalDetailsSchema.nullable(),
    detailsAfter: PracticalDetailsSchema.nullable(),
    protected: z.boolean(),
    scheduledFor: Instant.nullable(),
    supersedesNotificationId: z.uuid().nullable(),
    supersededByNotificationId: z.uuid().nullable(),
    createdByPersonId: z.uuid().nullable(),
    sourceEventId: z.uuid().nullable(),
    operationId: z.uuid().nullable(),
    queuedAt: Instant.nullable(),
    dispatchedAt: Instant.nullable(),
    suppressedAt: Instant.nullable(),
    correlationId: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Notification');
export type Notification = z.infer<typeof NotificationSchema>;

/**
 * The compose fields as other modules' in-process composition reads them
 * (`NotificationsService.composeIn`, `composeAndQueueIn`): the request body without its
 * request-text checks. A module composes from text it already stores (a team or offering name);
 * refusing a control character there would lose the notice inside an event handler, and stored
 * text never holds U+0000, which PostgreSQL cannot store. HTTP requests use
 * `ComposeNotificationBody`, which checks the text.
 */
export const ModuleComposeNotificationBody = withCommandMeta({
  kind: NotificationKindSchema,
  /**
   * SPK-COMMS-007: essential and promotional messages are separate. The communication policy binds
   * most kinds to a category (an essential kind is always operational, a renewal opportunity is
   * promotional); a mismatch is refused. Kinds the policy leaves open (a staff broadcast) must name
   * their category: there is no default.
   */
  category: NotificationCategorySchema.optional(),
  facilityId: z.uuid().optional(),
  subject: ModuleNotificationSubject.optional(),
  audience: AudienceSchema,
  title: TitleText,
  body: BodyText,
  detailsBefore: PracticalDetailsSchema.optional(),
  detailsAfter: PracticalDetailsSchema.optional(),
  /** Contains participant-private information: recipients are re-checked before dispatch (SPK-COMMS-003). */
  protected: z.boolean().default(false),
  /** Deliver no earlier than this instant (reminders); an obsolete unsent reminder is suppressed (SPK-COMMS-005). */
  scheduledFor: Instant.optional(),
});

/** POST /notifications: the compose fields with their request text checked (R2-TENANCY-INPUT-04). */
export const ComposeNotificationBody = ModuleComposeNotificationBody.extend({
  subject: NotificationSubjectSchema.optional(),
  title: Title,
  body: Body,
  detailsBefore: PracticalDetailsRequest.optional(),
  detailsAfter: PracticalDetailsRequest.optional(),
  ...RequestMeta,
}).openapi('ComposeNotificationRequest');
export type ComposeNotificationInput = z.infer<typeof ComposeNotificationBody>;

export const SendNotificationBody = withRequestMeta({}).openapi('SendNotificationRequest');
export type SendNotificationInput = z.infer<typeof SendNotificationBody>;

export const ListNotificationsQuery = PageRequestSchema.extend({
  status: NotificationStatusSchema.optional(),
  kind: NotificationKindSchema.optional(),
  facilityId: z.uuid().optional(),
});
export type ListNotificationsQuery = z.infer<typeof ListNotificationsQuery>;
export const NotificationPageSchema = pageSchema(NotificationSchema).openapi('NotificationPage');

/** SPK-COMMS-006: names and a count, never a shared contact list. */
export const RecipientPreviewEntrySchema = z
  .object({
    personId: z.uuid(),
    displayName: z.string(),
    basis: RecipientBasisSchema,
    basisDetail: z.string().nullable(),
    subjectPersonIds: z.array(z.uuid()),
  })
  .openapi('RecipientPreviewEntry');

export const RecipientPreviewSchema = z
  .object({
    notificationId: z.uuid(),
    /** Recipients are resolved from current permissions at preview time and again when sent. */
    resolvedAt: Instant,
    count: z.number().int().min(0),
    recipients: z.array(RecipientPreviewEntrySchema),
  })
  .openapi('RecipientPreview');
export type RecipientPreview = z.infer<typeof RecipientPreviewSchema>;

/**
 * SPK-COMMS-006 while composing (park UI redesign gap "live recipient count"): how many people an
 * audience resolves to right now and how each channel would reach them, without any name, id or
 * contact detail (names appear only in the recipient preview of a composed notice). Channels are
 * counted from each recipient's effective preferences for the category (SPK-COMMS-007): `optedOut`
 * is a stored choice to switch the channel off, `offByDefault` is the policy default for people who
 * stored none (pending DEC-012 and DEC-062: an engineering placeholder, not an approved channel
 * policy), `noProvider` counts recipients whose channel is on but has no messaging provider
 * configured (DEC-020). Somebody counts as reachable on a channel only when it has somewhere to
 * reach them now: an active account for the app, a usable address or device for the others.
 */
export const AudienceCountBody = z
  .object({
    kind: NotificationKindSchema,
    category: NotificationCategorySchema.optional(),
    facilityId: z.uuid().optional(),
    audience: AudienceSchema,
    protected: z.boolean().default(false),
  })
  .strict()
  .openapi('AudienceCountRequest');
export type AudienceCountInput = z.infer<typeof AudienceCountBody>;

export const AudienceChannelCountSchema = z
  .object({
    channel: DeliveryChannelSchema,
    reachable: z.number().int().min(0),
    optedOut: z.number().int().min(0),
    offByDefault: z.number().int().min(0),
    noProvider: z.number().int().min(0),
    /** The app: people who have no account. Others: no usable address, phone number or device. */
    noAddress: z.number().int().min(0),
    /** Whether messages of this category are sent on the channel at all today (§5.2, DEC-020). */
    available: z.boolean(),
  })
  .openapi('AudienceChannelCount');

export const AudienceCountSchema = z
  .object({
    resolvedAt: Instant,
    category: NotificationCategorySchema,
    /** Distinct people the audience resolves to from current permissions (SPK-COMMS-003). */
    count: z.number().int().min(0),
    /** People no channel would reach (every channel off, without a provider or an address). */
    unreachable: z.number().int().min(0),
    /** People who have no account, so nothing shown in the app reaches them. */
    noAccount: z.number().int().min(0),
    channels: z.array(AudienceChannelCountSchema),
    /** Channel approval and the essential/promotional split are pending decisions. */
    pendingDecisions: z.array(z.string()),
  })
  .openapi('AudienceCount');
export type AudienceCount = z.infer<typeof AudienceCountSchema>;

/**
 * Why a person is on the "not seen yet" list of a notice: they have no account and nothing else
 * reached them; nothing reached them and they have not opened it in the app; or a message to them
 * is still on its way.
 */
export const NotSeenReasonSchema = z.enum(['no_account', 'not_opened', 'on_its_way']);
export type NotSeenReason = z.infer<typeof NotSeenReasonSchema>;

export const NotSeenPersonSchema = z
  .object({
    recipientId: z.uuid(),
    personId: z.uuid(),
    displayName: z.string().nullable(),
    reason: NotSeenReasonSchema,
    /** Null when the reader may not open this person's record (SPK-IAM-003): ask someone who may. */
    phones: z.array(z.string()).nullable(),
  })
  .openapi('NotSeenPerson');
export type NotSeenPerson = z.infer<typeof NotSeenPersonSchema>;

/** Who has not seen a notice that should not wait (SPK-COMMS-004, SPK-UX-006). */
export const NotSeenListSchema = z
  .object({
    notificationId: z.uuid(),
    /** True for a sent notice of a kind that is worth a phone call and that still holds. */
    worthACall: z.boolean(),
    total: z.number().int().min(0),
    /** People without an account first; at most `NOT_SEEN_MAX`. */
    people: z.array(NotSeenPersonSchema),
  })
  .openapi('NotSeenList');
export type NotSeenList = z.infer<typeof NotSeenListSchema>;
export const NOT_SEEN_MAX = 200;

export const NotificationRecipientSchema = z
  .object({
    id: z.uuid(),
    notificationId: z.uuid(),
    personId: z.uuid(),
    basis: RecipientBasisSchema,
    basisDetail: z.string().nullable(),
    subjectPersonIds: z.array(z.uuid()),
    /** The recipient's name from the person directory (SPK-UX-006); null when it has none. */
    displayName: z.string().nullable(),
    status: RecipientStatusSchema,
    resolvedAt: Instant,
    authorizedAt: Instant.nullable(),
    revokedAt: Instant.nullable(),
    revocationReason: z.string().nullable(),
    /**
     * Set when a newer notice about the same subject replaced this one for this recipient only
     * (SPK-COMMS-005): nothing more is sent to them from this notice; one not yet dispatched is
     * never sent to them at all. A notice replaced for everyone carries the notification's own
     * `supersededByNotificationId` instead.
     */
    supersededByNotificationId: z.uuid().nullable(),
    supersededAt: Instant.nullable(),
    revision: Revision,
  })
  .openapi('NotificationRecipient');
export type NotificationRecipient = z.infer<typeof NotificationRecipientSchema>;

export const DeliveryAttemptSchema = z
  .object({
    id: z.uuid(),
    notificationId: z.uuid(),
    recipientId: z.uuid(),
    channel: DeliveryChannelSchema,
    provider: z.string(),
    providerMessageId: z.string().nullable(),
    status: DeliveryStatusSchema,
    queuedAt: Instant,
    attemptedAt: Instant.nullable(),
    acceptedAt: Instant.nullable(),
    deliveredAt: Instant.nullable(),
    failedAt: Instant.nullable(),
    readAt: Instant.nullable(),
    acknowledgedAt: Instant.nullable(),
    failureCode: DeliveryFailureCodeSchema.nullable(),
    error: z.string().nullable(),
    /** The failed attempt this one retries (SPK-COMMS-004, COM-02); null for a first attempt. */
    retryOfAttemptId: z.uuid().nullable(),
    revision: Revision,
  })
  .openapi('DeliveryAttempt');
export type DeliveryAttempt = z.infer<typeof DeliveryAttemptSchema>;

/**
 * SPK-COMMS-011 (proposed amendment PA-20): delivery followed the recipient's own choice. A
 * channel the notice was not sent on (its topic switched off, or the participant muted), or an
 * attempt held until the end of the recipient's quiet hours. A fact: never changed.
 */
export const DeliveryPreferenceDecisionSchema = z
  .object({
    id: z.uuid(),
    recipientId: z.uuid(),
    channel: DeliveryChannelSchema,
    decision: z.enum(['not_sent', 'held']),
    reason: z.enum(['topic_off', 'participant_muted', 'quiet_hours']),
    topic: z.enum(['reminders', 'coach_requests', 'results', 'new_programs']),
    attemptId: z.uuid().nullable(),
    heldUntil: Instant.nullable(),
    decidedAt: Instant,
  })
  .openapi('DeliveryPreferenceDecision');
export type DeliveryPreferenceDecision = z.infer<typeof DeliveryPreferenceDecisionSchema>;

export const NotificationDeliveriesSchema = z
  .object({
    notification: NotificationSchema,
    recipients: z.array(NotificationRecipientSchema),
    attempts: z.array(DeliveryAttemptSchema),
    /** Empty unless the organization uses notice topics (capability `notification_topics`). */
    preferenceDecisions: z.array(DeliveryPreferenceDecisionSchema),
  })
  .openapi('NotificationDeliveries');
export type NotificationDeliveries = z.infer<typeof NotificationDeliveriesSchema>;

/**
 * SPK-COMMS-004 (COM-02): retry one failed external delivery as a new attempt. An unknown outcome
 * is never retried (it may have reached the person); a revoked recipient is refused.
 */
export const RetryDeliveryBody = withRequestMeta({})
  .extend({ reason: Reason })
  .openapi('RetryDeliveryRequest');
export type RetryDeliveryInput = z.infer<typeof RetryDeliveryBody>;

/**
 * §4.11 "unknown kept explicit until reconciled", §5.11 "supported resolution actions"
 * (R4-COMMS-AUTOMATION-07): record what staff established about a push, email or SMS hand-off whose
 * outcome is `unknown` — the provider accepted it, it was delivered, or it never reached the person
 * (`failed`, which a retry may then repeat) — with the evidence they checked. Only an `unknown`
 * attempt is reconciled. A reconciled `delivered` or `failed` is final: a later provider receipt
 * cannot overwrite it. A reconciled `provider_accepted` is what it says, an acceptance, and still
 * moves to `delivered` or `failed` when the provider's receipt arrives, as any accepted attempt
 * does (SPK-COMMS-004).
 */
export const ReconcileDeliveryOutcomeSchema = z
  .enum(['provider_accepted', 'delivered', 'failed'])
  .openapi('ReconcileDeliveryOutcome');
export const ReconcileDeliveryBody = withRequestMeta({
  outcome: ReconcileDeliveryOutcomeSchema,
  /** What was checked (the provider's console, the person themself): kept in the audit record. */
  evidence: Note,
}).openapi('ReconcileDeliveryRequest');
export type ReconcileDeliveryInput = z.infer<typeof ReconcileDeliveryBody>;

// ---------------------------------------------------------------------------------------------
// Inbox (in-app notices = delivery attempts on the in_app channel; SPK-UX-003)
// ---------------------------------------------------------------------------------------------
export const InboxItemSchema = z
  .object({
    attemptId: z.uuid(),
    notificationId: z.uuid(),
    kind: NotificationKindSchema,
    category: NotificationCategorySchema,
    title: z.string(),
    body: z.string(),
    facilityId: z.uuid().nullable(),
    subject: NotificationSubjectSchema.nullable(),
    detailsBefore: PracticalDetailsSchema.nullable(),
    detailsAfter: PracticalDetailsSchema.nullable(),
    status: DeliveryStatusSchema,
    deliveredAt: Instant.nullable(),
    readAt: Instant.nullable(),
    acknowledgedAt: Instant.nullable(),
    /**
     * Set when a newer notice about the same subject replaced this one for the reader, or for
     * everyone (SPK-COMMS-005).
     */
    supersededByNotificationId: z.uuid().nullable(),
    /**
     * The participants this notice concerns for the reader (SPK-UX-003 "each action must identify
     * the participant"): the reader themself, or the people whose `receive_messages` grant reached
     * them. Ids only; names come from the person directory.
     */
    subjectPersonIds: z.array(z.uuid()),
    /** Revision of the delivery attempt; send it as `expectedRevision` to read or acknowledge. */
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('InboxItem');
export type InboxItem = z.infer<typeof InboxItemSchema>;

export const InboxQuery = PageRequestSchema.extend({
  unreadOnly: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
});
export type InboxQuery = z.infer<typeof InboxQuery>;

export const InboxPageSchema = pageSchema(InboxItemSchema).openapi('InboxPage');

/**
 * The customer app's inbox badge (SPK-UX-003): delivered in-app notices not yet read, excluding
 * ones a newer notice replaced (SPK-COMMS-005) and protected ones the reader may no longer be
 * served. Counted up to `cap`; `capped` says there are more.
 */
export const InboxUnreadCountSchema = z
  .object({
    unread: z.number().int().min(0),
    capped: z.boolean(),
    cap: z.number().int().min(1),
  })
  .openapi('InboxUnreadCount');
export type InboxUnreadCount = z.infer<typeof InboxUnreadCountSchema>;
export type InboxPage = z.infer<typeof InboxPageSchema>;

export const MarkReadBody = withRequestMeta({}).openapi('MarkNotificationReadRequest');
export type MarkReadInput = z.infer<typeof MarkReadBody>;

export const AcknowledgeBody = withRequestMeta({
  note: Note.optional(),
}).openapi('AcknowledgeNotificationRequest');
export type AcknowledgeInput = z.infer<typeof AcknowledgeBody>;

// ---------------------------------------------------------------------------------------------
// Preferences (SPK-COMMS-007)
// ---------------------------------------------------------------------------------------------
export const CommunicationPreferenceSchema = z
  .object({
    channel: DeliveryChannelSchema,
    category: NotificationCategorySchema,
    enabled: z.boolean(),
    /** False when the value is the policy default rather than a stored choice. */
    stored: z.boolean(),
    /** Operational in-app notices cannot be disabled (SPK-COMMS-007). */
    locked: z.boolean(),
    /** Whether messages of this category are sent on the channel at all today (§5.2, DEC-020). */
    available: z.boolean(),
    updatedAt: Instant.nullable(),
  })
  .openapi('CommunicationPreference');
export type CommunicationPreference = z.infer<typeof CommunicationPreferenceSchema>;

export const CommunicationPreferencesSchema = z
  .object({
    personId: z.uuid(),
    preferences: z.array(CommunicationPreferenceSchema),
  })
  .openapi('CommunicationPreferences');
export type CommunicationPreferences = z.infer<typeof CommunicationPreferencesSchema>;

export const UpdatePreferencesBody = withRequestMeta({
  preferences: z
    .array(
      z.object({
        channel: DeliveryChannelSchema,
        category: NotificationCategorySchema,
        enabled: z.boolean(),
      }),
    )
    .min(1)
    .max(8),
}).openapi('UpdateCommunicationPreferencesRequest');
export type UpdatePreferencesInput = z.infer<typeof UpdatePreferencesBody>;

// ---------------------------------------------------------------------------------------------
// Calendar feeds (SPK-COMMS-008)
// ---------------------------------------------------------------------------------------------
export const CalendarFeedScopeSchema = z
  .object({ subjectPersonIds: z.array(z.uuid()) })
  .openapi('CalendarFeedScope');
export type CalendarFeedScope = z.infer<typeof CalendarFeedScopeSchema>;

export const CalendarFeedSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    label: z.string().nullable(),
    scope: CalendarFeedScopeSchema,
    lastAccessedAt: Instant.nullable(),
    accessCount: z.number().int().min(0),
    revokedAt: Instant.nullable(),
    revision: Revision,
    createdAt: Instant,
  })
  .openapi('CalendarFeed');
export type CalendarFeed = z.infer<typeof CalendarFeedSchema>;

export const CreateCalendarFeedBody = withRequestMeta({
  label: Label.optional(),
  /** Other people whose activities the feed includes; the owner must hold `view` over each (re-checked on every fetch). */
  subjectPersonIds: z.array(z.uuid()).max(50).default([]),
}).openapi('CreateCalendarFeedRequest');
export type CreateCalendarFeedInput = z.infer<typeof CreateCalendarFeedBody>;

/** The token is returned exactly once; only its hash is stored. */
export const CalendarFeedCreatedSchema = CalendarFeedSchema.extend({
  token: z.string(),
  path: z.string(),
}).openapi('CalendarFeedCreated');
export type CalendarFeedCreated = z.infer<typeof CalendarFeedCreatedSchema>;

/**
 * The reason is checked as communications text. `withCommandMeta` puts the metadata's own `reason`
 * over one named in its shape, so it is set again after (the shape keeps the property order).
 */
export const RevokeCalendarFeedBody = withCommandMeta({ reason: Reason.optional() })
  .extend({ reason: Reason.optional(), policyReferences: RequestMeta.policyReferences })
  .openapi('RevokeCalendarFeedRequest');
export type RevokeCalendarFeedInput = z.infer<typeof RevokeCalendarFeedBody>;

export const CalendarFeedListSchema = z
  .object({ feeds: z.array(CalendarFeedSchema) })
  .openapi('CalendarFeedList');

// ---------------------------------------------------------------------------------------------
// Push devices (SPK-UX-001 push notification registration, SPK-COMMS-003/004, SPK-IAM-006; COM-01)
// ---------------------------------------------------------------------------------------------
export const PushPlatformSchema = z.enum(['ios', 'android', 'web']).openapi('PushPlatform');
export type PushPlatformValue = z.infer<typeof PushPlatformSchema>;
export const PushDeviceStatusSchema = z.enum(['active', 'revoked']).openapi('PushDeviceStatus');
export type PushDeviceStatusValue = z.infer<typeof PushDeviceStatusSchema>;

/** A registered device. The token is never returned, logged or audited: only its last 4 characters. */
export const PushDeviceSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    accountId: z.uuid(),
    platform: PushPlatformSchema,
    tokenHint: z.string(),
    appVersion: z.string().nullable(),
    status: PushDeviceStatusSchema,
    registeredAt: Instant,
    lastSeenAt: Instant,
    revokedAt: Instant.nullable(),
    revokedReason: z.string().nullable(),
    revision: Revision,
  })
  .openapi('PushDevice');
export type PushDevice = z.infer<typeof PushDeviceSchema>;

export const RegisterPushDeviceBody = withRequestMeta({
  platform: PushPlatformSchema,
  /** The platform push token of this app install (opaque; stored only while the device is active). */
  token: singleLine(z.string().trim().min(1).max(4096)),
  appVersion: singleLine(z.string().trim().min(1).max(50)).optional(),
}).openapi('RegisterPushDeviceRequest');
export type RegisterPushDeviceInput = z.infer<typeof RegisterPushDeviceBody>;

export const RevokePushDeviceBody = withRequestMeta({})
  .extend({ reason: Reason })
  .openapi('RevokePushDeviceRequest');
export type RevokePushDeviceInput = z.infer<typeof RevokePushDeviceBody>;

export const PushDeviceListSchema = z
  .object({ devices: z.array(PushDeviceSchema) })
  .openapi('PushDeviceList');
export type PushDeviceList = z.infer<typeof PushDeviceListSchema>;

// ---------------------------------------------------------------------------------------------
// Provider delivery receipts (webhooks, §4.11): authenticated, durably recorded, duplicate-tolerant
// ---------------------------------------------------------------------------------------------
export const DeliveryReceiptStatusSchema = z
  .enum(['accepted', 'delivered', 'failed'])
  .openapi('DeliveryReceiptStatus');
export type DeliveryReceiptStatus = z.infer<typeof DeliveryReceiptStatusSchema>;

export const DeliveryReceiptSchema = z
  .object({
    attemptId: z.uuid(),
    organizationId: z.uuid(),
    providerMessageId: noNul(z.string().min(1).max(200)),
    status: DeliveryReceiptStatusSchema,
    error: noNul(z.string().max(2000)).nullable().default(null),
    occurredAt: Instant.optional(),
    /**
     * What the provider learned about the address itself: it does not exist (`bounced`), the
     * provider will not send to it (`suppressed`), or its owner reported the mail as spam
     * (`complained`). Nothing more is sent to it from then on (SPK-COMMS-004).
     */
    addressProblem: z.enum(['bounced', 'suppressed', 'complained']).optional(),
  })
  .openapi('DeliveryReceipt');
export type DeliveryReceipt = z.infer<typeof DeliveryReceiptSchema>;

/** Envelope the fake messaging provider posts. A real adapter reads its own provider's envelope. */
export const MessagingWebhookBody = z
  .object({
    id: noNul(z.string().min(1).max(200)),
    type: z.literal('delivery.receipt'),
    data: DeliveryReceiptSchema,
  })
  .openapi('MessagingWebhookRequest');
export type MessagingWebhookInput = z.infer<typeof MessagingWebhookBody>;

/**
 * `inboxEventId` is null for a correctly signed event that says nothing about a message of ours
 * (an opened link, an address list change): it is acknowledged and nothing is recorded.
 */
export const WebhookAcceptedSchema = z
  .object({ inboxEventId: z.uuid().nullable(), duplicate: z.boolean() })
  .openapi('WebhookAccepted');

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});

function register(input: {
  method: 'get' | 'post' | 'patch';
  path: string;
  summary: string;
  requirements: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
  status?: 200 | 201 | 202;
  idempotent?: boolean;
  public?: boolean;
}): void {
  const status = input.status ?? (input.method === 'post' ? 201 : 200);
  openApiRegistry.registerPath({
    method: input.method,
    path: input.path,
    summary: input.summary,
    description: `Implements ${input.requirements}.${
      input.idempotent ? ' Requires an Idempotency-Key header (§4.9).' : ''
    }`,
    tags: ['Communications'],
    ...(input.public ? { security: [] } : {}),
    request: {
      ...(input.params ? { params: input.params as never } : {}),
      ...(input.query ? { query: input.query as never } : {}),
      ...(input.body ? { body: { content: { 'application/json': { schema: input.body } } } } : {}),
    },
    responses: {
      [status]: {
        description: 'Success',
        content: { 'application/json': { schema: input.response } },
      },
      400: errorResponse('Validation failed'),
      401: errorResponse('Authentication required'),
      403: errorResponse('Access denied or participant authority required'),
      404: errorResponse('Not found or not visible'),
      409: errorResponse('Conflict (stale revision, invalid transition, idempotency)'),
    },
  });
}

register({
  method: 'post',
  path: '/notifications',
  summary: 'Compose a notification against an authorized audience (staff)',
  requirements: 'SPK-COMMS-002, SPK-COMMS-006, SPK-COMMS-007',
  body: ComposeNotificationBody,
  response: NotificationSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/notifications',
  summary: 'List notifications of the organization (staff), newest first',
  requirements: 'SPK-COMMS-006, SPK-UX-006',
  query: ListNotificationsQuery,
  response: NotificationPageSchema,
});
register({
  method: 'get',
  path: '/notifications/{id}',
  summary: 'Read a notification (staff)',
  requirements: 'SPK-COMMS-006',
  params: IdParams,
  response: NotificationSchema,
});
register({
  method: 'get',
  path: '/notifications/{id}/recipients',
  summary:
    'Preview the recipients resolved from current permissions: names and count, no contact details',
  requirements: 'SPK-COMMS-003, SPK-COMMS-006',
  params: IdParams,
  response: RecipientPreviewSchema,
});
register({
  method: 'post',
  path: '/notifications/{id}/send',
  summary: 'Confirm the send: resolve recipients now and queue delivery',
  requirements: 'SPK-COMMS-003, SPK-COMMS-005, SPK-COMMS-006',
  params: IdParams,
  body: SendNotificationBody,
  response: NotificationSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/notifications/{id}/deliveries',
  summary: 'Read recipients and delivery attempts with their actual states (staff)',
  requirements: 'SPK-COMMS-004, SPK-UX-006',
  params: IdParams,
  response: NotificationDeliveriesSchema,
});
register({
  method: 'post',
  path: '/delivery-attempts/{id}/retry',
  summary:
    'Retry one failed push, email or SMS delivery as a new queued attempt; unknown outcomes and revoked recipients are refused',
  requirements: 'SPK-COMMS-004, SPK-COMMS-003, §4.7 invariant 10',
  params: IdParams,
  body: RetryDeliveryBody,
  response: DeliveryAttemptSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/delivery-attempts/{id}/reconcile',
  summary:
    'Record the outcome staff established for a push, email or SMS delivery whose outcome is unknown (accepted, delivered, or failed and then retryable)',
  requirements: 'SPK-COMMS-004, §4.11, §5.11, SPK-UX-006',
  params: IdParams,
  body: ReconcileDeliveryBody,
  response: DeliveryAttemptSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/me/inbox',
  summary: 'In-app notices for the authenticated person, newest first',
  requirements: 'SPK-COMMS-001, SPK-UX-003',
  query: InboxQuery,
  response: InboxPageSchema,
});
register({
  method: 'get',
  path: '/me/inbox/unread-count',
  summary: 'How many in-app notices the authenticated person has not read (inbox badge)',
  requirements: 'SPK-UX-003, SPK-COMMS-004, SPK-COMMS-005',
  response: InboxUnreadCountSchema,
});
register({
  method: 'post',
  path: '/notification-audience-counts',
  summary:
    'Count the recipients an audience resolves to now, by channel with opt-outs (no names; staff composer)',
  requirements:
    'SPK-COMMS-003, SPK-COMMS-006, SPK-COMMS-007 (channel policy pending DEC-012, DEC-062)',
  body: AudienceCountBody,
  response: AudienceCountSchema,
  status: 200,
});
register({
  method: 'get',
  path: '/notifications/{id}/not-seen',
  summary:
    'People a sent notice has not reached yet, with a phone number for readers who may see it',
  requirements: 'SPK-COMMS-004, SPK-UX-006, SPK-IAM-003',
  params: IdParams,
  response: NotSeenListSchema,
  status: 200,
});
register({
  method: 'post',
  path: '/me/inbox/{id}/read',
  summary: 'Mark an in-app notice as read',
  requirements: 'SPK-COMMS-004',
  params: IdParams,
  body: MarkReadBody,
  response: InboxItemSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/me/inbox/{id}/acknowledge',
  summary: 'Acknowledge a notice (recorded once per recipient)',
  requirements: 'SPK-COMMS-004',
  params: IdParams,
  body: AcknowledgeBody,
  response: InboxItemSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/me/communication-preferences',
  summary: 'Effective channel preferences per category',
  requirements: 'SPK-COMMS-007',
  response: CommunicationPreferencesSchema,
});
register({
  method: 'patch',
  path: '/me/communication-preferences',
  summary: 'Choose channels per category; in-app operational notices cannot be disabled',
  requirements: 'SPK-COMMS-001, SPK-COMMS-007',
  body: UpdatePreferencesBody,
  response: CommunicationPreferencesSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/me/calendar-feeds',
  summary: 'List the private calendar feeds of the authenticated person (no tokens)',
  requirements: 'SPK-COMMS-008',
  response: CalendarFeedListSchema,
});
register({
  method: 'post',
  path: '/me/calendar-feeds',
  summary:
    'Create a private calendar feed; the token is returned once and a replay answers IDEMPOTENCY_SECRET_WITHHELD',
  requirements: 'SPK-COMMS-008',
  body: CreateCalendarFeedBody,
  response: CalendarFeedCreatedSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/me/calendar-feeds/{id}/revoke',
  summary: 'Revoke a calendar feed: future fetches are refused',
  requirements: 'SPK-COMMS-008, SPK-IAM-006',
  params: IdParams,
  body: RevokeCalendarFeedBody,
  response: CalendarFeedSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/me/push-devices',
  summary:
    'Register this app install for push notices; re-registering the same token refreshes it, and a token active for another account moves here',
  requirements: 'SPK-UX-001, SPK-COMMS-003, SPK-COMMS-004',
  body: RegisterPushDeviceBody,
  response: PushDeviceSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/me/push-devices',
  summary: 'Push devices registered by the signed-in account (token hints only)',
  requirements: 'SPK-UX-001',
  response: PushDeviceListSchema,
});
register({
  method: 'post',
  path: '/me/push-devices/{id}/revoke',
  summary: 'Revoke a push device: it receives nothing more and its token is erased',
  requirements: 'SPK-UX-001, SPK-IAM-006',
  params: IdParams,
  body: RevokePushDeviceBody,
  response: PushDeviceSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/webhooks/messaging/{provider}',
  summary:
    'Provider delivery receipt (signed); recorded once in the inbox and processed by a worker',
  requirements: 'SPK-COMMS-004, §4.11, §4.12',
  params: z.object({ provider: z.string() }),
  // Each provider posts its own envelope; this is the fake's. The signature covers the raw bytes.
  body: MessagingWebhookBody,
  response: WebhookAcceptedSchema,
  status: 202,
  public: true,
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/calendar-feeds/{token}.ics',
  summary: 'Fetch a private calendar feed (iCalendar); stable event identities',
  description:
    'Implements SPK-COMMS-008. Authorized by the feed token alone; a revoked or unknown token is not found. Entries are limited to people the feed owner currently holds view over (SPK-IAM-006).',
  tags: ['Communications'],
  security: [],
  request: { params: z.object({ token: z.string() }) as never },
  responses: {
    200: {
      description: 'iCalendar document',
      content: { 'text/calendar': { schema: z.string() } },
    },
    404: errorResponse('Unknown or revoked feed'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/open',
  summary: 'The web page behind a link in a message: hands over to the customer app',
  description:
    'Implements SPK-COMMS-001 (§4.13). Signed out; shows nothing about a person and changes nothing. `to` is one of a closed list of places, `id` a UUID where the place needs one.',
  tags: ['Communications'],
  security: [],
  request: {
    query: z.object({ to: z.string().optional(), id: z.string().optional() }) as never,
  },
  responses: {
    200: { description: 'A web page', content: { 'text/html': { schema: z.string() } } },
    404: { description: 'Not a link of ours', content: { 'text/html': { schema: z.string() } } },
  },
});
for (const method of ['get', 'post'] as const) {
  openApiRegistry.registerPath({
    method,
    path: '/unsubscribe',
    summary:
      method === 'get'
        ? 'The web page behind the unsubscribe link of a promotional email; changes nothing'
        : 'Turn promotional email off for the person the email was sent to (one-click unsubscribe)',
    description:
      'Implements SPK-COMMS-007. Signed out: the token in the link is signed and names the email it came with. Essential notices are not affected.',
    tags: ['Communications'],
    security: [],
    request: { query: z.object({ t: z.string().optional() }) as never },
    responses: {
      200: { description: 'A web page', content: { 'text/html': { schema: z.string() } } },
      404: { description: 'Not a link of ours', content: { 'text/html': { schema: z.string() } } },
    },
  });
}
