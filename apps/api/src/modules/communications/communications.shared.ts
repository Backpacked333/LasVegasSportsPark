import {
  AudienceSchema,
  errors,
  z,
  type Audience,
  type CalendarFeed,
  type DeliveryAttempt,
  type InboxItem,
  type Notification,
  type NotificationRecipient,
  type Principal,
} from '@sportspark/contracts';
import type {
  CalendarFeedsTable,
  DeliveryAttemptsTable,
  NotificationRecipientsTable,
  NotificationsTable,
} from '@sportspark/db';
import { sql, type RawBuilder, type Selectable, type SqlBool } from 'kysely';

export type NotificationRow = Selectable<NotificationsTable>;
export type RecipientRow = Selectable<NotificationRecipientsTable>;
export type AttemptRow = Selectable<DeliveryAttemptsTable>;
export type CalendarFeedRow = Selectable<CalendarFeedsTable>;

export function organizationOf(principal: Principal): string {
  if (!principal.organizationId) throw errors.authenticationRequired();
  return principal.organizationId;
}

/** Customer-facing `/me` commands act on the principal's own person. */
export function personOf(principal: Principal): string {
  if (!principal.personId) {
    throw errors.authenticationRequired('The account is not attached to a person.');
  }
  return principal.personId;
}

export const iso = (value: Date | string): string => new Date(value).toISOString();
export const isoOrNull = (value: Date | string | null): string | null =>
  value === null ? null : iso(value);

// ---------------------------------------------------------------------------------------------
// Keyset pages (§4.5, api-and-events.md "Pagination"): newest first on (created_at desc, id desc).
// The columns are stamped by the database (`default now()`, microseconds on PostgreSQL), so the
// cursor carries the instant at the database's own precision. A JavaScript Date keeps only
// milliseconds: a cursor built from one skipped every later row of the boundary row's millisecond,
// all the rows one transaction wrote among them (R2-API-CONTRACT-01).
// ---------------------------------------------------------------------------------------------

/**
 * The instant shape `cursorInstant` writes: whole seconds, up to six fraction digits, UTC `Z`.
 * The millisecond cursors issued before R2-API-CONTRACT-01 have the same shape.
 */
const CURSOR_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * A keyset cursor: the boundary row's instant (ISO-8601 UTC, up to microseconds) and id. Only an
 * instant PostgreSQL can represent decodes: the calendar date is checked (`z.iso.datetime`), and
 * year 0000, which ISO-8601 allows but PostgreSQL rejects (there is no year 0), is refused. Any
 * other cursor decodes to null, the first page, instead of failing the `::timestamptz` cast in
 * `afterCursor` as a server fault.
 */
export const CreatedCursor = z.object({
  createdAt: z.iso
    .datetime()
    .regex(CURSOR_INSTANT)
    .refine((value) => !value.startsWith('0000-')),
  id: z.uuid(),
});
export type CreatedKeyset = z.infer<typeof CreatedCursor>;

/**
 * `column` as an ISO-8601 UTC instant with microseconds, whatever the session's DateStyle and
 * TimeZone; selected as `cursor_at` beside the row and encoded into the next cursor unchanged.
 */
export function cursorInstant(column: string): RawBuilder<string> {
  return sql<string>`to_char(${sql.ref(column)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/**
 * Rows strictly after the cursor in (created_at desc, id desc) order. The instant is compared as
 * the text the cursor carries, never through a Date, so no sub-millisecond part is lost.
 */
export function afterCursor(
  createdColumn: string,
  idColumn: string,
  cursor: CreatedKeyset,
): RawBuilder<SqlBool> {
  return sql<SqlBool>`(${sql.ref(createdColumn)}, ${sql.ref(idColumn)}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`;
}

export function audienceOf(row: Pick<NotificationRow, 'audience'>): Audience {
  return AudienceSchema.parse(row.audience);
}

export function toNotification(row: NotificationRow): Notification {
  return {
    id: row.id,
    kind: row.kind,
    category: row.category,
    status: row.status,
    suppressionReason: row.suppression_reason,
    facilityId: row.facility_id,
    subject:
      row.subject_type !== null && row.subject_id !== null
        ? { type: row.subject_type, id: row.subject_id }
        : null,
    audience: audienceOf(row),
    title: row.title,
    body: row.body,
    detailsBefore: (row.details_before as Record<string, unknown> | null) ?? null,
    detailsAfter: (row.details_after as Record<string, unknown> | null) ?? null,
    protected: row.protected,
    scheduledFor: isoOrNull(row.scheduled_for),
    supersedesNotificationId: row.supersedes_notification_id,
    supersededByNotificationId: row.superseded_by_notification_id,
    createdByPersonId: row.created_by_person_id,
    sourceEventId: row.source_event_id,
    operationId: row.operation_id,
    queuedAt: isoOrNull(row.queued_at),
    dispatchedAt: isoOrNull(row.dispatched_at),
    suppressedAt: isoOrNull(row.suppressed_at),
    correlationId: row.correlation_id,
    revision: row.revision,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export function toRecipient(
  row: RecipientRow,
  displayName: string | null = null,
): NotificationRecipient {
  return {
    id: row.id,
    notificationId: row.notification_id,
    personId: row.person_id,
    basis: row.resolved_basis,
    basisDetail: row.basis_detail,
    subjectPersonIds: [...row.subject_person_ids],
    displayName,
    status: row.status,
    resolvedAt: iso(row.resolved_at),
    authorizedAt: isoOrNull(row.authorized_at),
    revokedAt: isoOrNull(row.revoked_at),
    revocationReason: row.revocation_reason,
    supersededByNotificationId: row.superseded_by_notification_id,
    supersededAt: isoOrNull(row.superseded_at),
    revision: row.revision,
  };
}

export function toAttempt(row: AttemptRow): DeliveryAttempt {
  return {
    id: row.id,
    notificationId: row.notification_id,
    recipientId: row.recipient_id,
    channel: row.channel,
    provider: row.provider,
    providerMessageId: row.provider_message_id,
    status: row.status,
    queuedAt: iso(row.queued_at),
    attemptedAt: isoOrNull(row.attempted_at),
    acceptedAt: isoOrNull(row.accepted_at),
    deliveredAt: isoOrNull(row.delivered_at),
    failedAt: isoOrNull(row.failed_at),
    readAt: isoOrNull(row.read_at),
    acknowledgedAt: isoOrNull(row.acknowledged_at),
    failureCode: row.failure_code,
    error: row.error,
    retryOfAttemptId: row.retry_of_attempt_id,
    revision: row.revision,
  };
}

/** Inbox row: an in-app delivery attempt joined to its notification. */
export interface InboxRow {
  attempt_id: string;
  attempt_status: AttemptRow['status'];
  attempt_revision: number;
  subject_person_ids: string[];
  attempt_created_at: Date | string;
  delivered_at: Date | string | null;
  read_at: Date | string | null;
  acknowledged_at: Date | string | null;
  notification_id: string;
  kind: NotificationRow['kind'];
  category: NotificationRow['category'];
  title: string;
  body: string;
  facility_id: string | null;
  subject_type: string | null;
  subject_id: string | null;
  details_before: unknown;
  details_after: unknown;
  /** The recipient's own pointer (migration 1011), else the notification's (migration 1001). */
  superseded_by_notification_id: string | null;
}

export function toInboxItem(row: InboxRow): InboxItem {
  return {
    attemptId: row.attempt_id,
    notificationId: row.notification_id,
    kind: row.kind,
    category: row.category,
    title: row.title,
    body: row.body,
    facilityId: row.facility_id,
    subject:
      row.subject_type !== null && row.subject_id !== null
        ? { type: row.subject_type, id: row.subject_id }
        : null,
    detailsBefore: (row.details_before as Record<string, unknown> | null) ?? null,
    detailsAfter: (row.details_after as Record<string, unknown> | null) ?? null,
    // A copy that waited for its reader's account has reached them now that they read it.
    status: row.attempt_status === 'queued' ? 'delivered' : row.attempt_status,
    deliveredAt: isoOrNull(
      row.delivered_at ?? (row.attempt_status === 'queued' ? row.attempt_created_at : null),
    ),
    readAt: isoOrNull(row.read_at),
    acknowledgedAt: isoOrNull(row.acknowledged_at),
    supersededByNotificationId: row.superseded_by_notification_id,
    subjectPersonIds: [...row.subject_person_ids],
    revision: row.attempt_revision,
    createdAt: iso(row.attempt_created_at),
  };
}

export function toCalendarFeed(row: CalendarFeedRow): CalendarFeed {
  const scope = row.scope as { subjectPersonIds?: unknown };
  return {
    id: row.id,
    personId: row.person_id,
    label: row.label,
    scope: {
      subjectPersonIds: Array.isArray(scope.subjectPersonIds)
        ? scope.subjectPersonIds.filter((v): v is string => typeof v === 'string')
        : [],
    },
    lastAccessedAt: isoOrNull(row.last_accessed_at),
    accessCount: row.access_count,
    revokedAt: isoOrNull(row.revoked_at),
    revision: row.revision,
    createdAt: iso(row.created_at),
  };
}

export const uniqueStrings = (values: Iterable<string>): string[] => [...new Set(values)];

/** The longest notice title the compose contract accepts (`ComposeNotificationBody` Title). */
export const NOTICE_TITLE_MAX = 200;
const ELLIPSIS = '…';

/**
 * R2-TENANCY-INPUT-02 (SPK-COMMS-002, SPK-COMMS-005): a notice title built around stored text (an
 * event title or a team name of up to 200 characters) is kept within the compose limit by
 * shortening the name, never the words around it, so the composition never fails inside an event
 * handler. A shortened name ends in an ellipsis and never splits a surrogate pair.
 */
export function noticeTitle(
  prefix: string,
  name: string,
  suffix = '',
  max: number = NOTICE_TITLE_MAX,
): string {
  const full = `${prefix}${name}${suffix}`;
  if (full.length <= max) return full;
  const room = max - prefix.length - suffix.length - ELLIPSIS.length;
  if (room <= 0) return full.slice(0, max);
  let cut = name.slice(0, room);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${prefix}${cut.trimEnd()}${ELLIPSIS}${suffix}`;
}
