import { Inject, Injectable } from '@nestjs/common';
import {
  ModuleComposeNotificationBody,
  decodeCursor,
  encodeCursor,
  errors,
  newId,
  systemPrincipal,
  z,
  AudienceSchema,
  type Audience,
  type AudienceCount,
  type AudienceCountInput,
  type DeliveryFailureCodeValue,
  type EventDetails,
  type ListNotificationsQuery,
  type Notification,
  type NotificationCategoryValue,
  type NotificationKindValue,
  type NotificationDeliveries,
  type Page,
  type Principal,
  type RecipientPreview,
  type SuppressionReasonSchema,
} from '@sportspark/contracts';
import { json, type Database, type Db, type DeliveryAttemptsTable } from '@sportspark/db';
import { sql, type ExpressionBuilder, type Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationsService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  type ActionDefinition,
  type Clock,
  type Trx,
  listFacilityScope,
} from '../../../kernel';
import { PERSON_DIRECTORY_PORT, PeopleService, type PersonDirectoryPort } from '../../identity';
import { CommunicationsActions } from '../communications.actions';
import {
  DeliveryDelivered,
  DeliveryFailed,
  DeliveryRequested,
  NotificationComposed,
  NotificationDispatched,
  NotificationQueued,
  NotificationSuppressed,
  RecipientRevoked,
} from '../communications.events';
import {
  DeliveryAttemptMachine,
  NotificationMachine,
  RecipientMachine,
} from '../communications.machines';
import {
  ALL_CHANNELS,
  COMMUNICATIONS_POLICY,
  type CommunicationsPolicy,
} from '../communications.policy';
import {
  CreatedCursor,
  afterCursor,
  audienceOf,
  cursorInstant,
  iso,
  organizationOf,
  toAttempt,
  toNotification,
  toRecipient,
  type NotificationRow,
  type RecipientRow,
} from '../communications.shared';
import { AudienceResolver, type ResolvedRecipient } from './audience-resolver';
import { Channels } from './channels';
import { NotificationSettingsService } from './notification-settings.service';
import { PreferencesService } from './preferences.service';
import { PRIVATE_PUSH_TEXT, pushWords, type NoticeWords } from './push-text';
import { RecipientAddresses } from './recipient-addresses';
import { WaitingNotices } from './waiting-notices';

/**
 * Input for services composing notices (staff controller or another module's handler). The
 * controller has already checked the request text (`ComposeNotificationBody`); in-process callers
 * compose from text they store, read with `ModuleComposeNotificationBody` (R2-TENANCY-INPUT-04).
 */
export type ComposeInput = z.input<typeof ModuleComposeNotificationBody> & {
  /** The domain event that triggered the notice; a replay never composes a second one. */
  sourceEventId?: string | null;
  correlationId?: string | null;
};

export interface QueueOptions {
  expectedRevision?: number;
  reason?: string | null;
  correlationId?: string | null;
}

/**
 * In-process only: a notice about several events (SPK-COMMS-002), told to those of its audience
 * whom exactly these events concern. The audience still says why each of them may be told, and is
 * what the re-checks before dispatch and hand-off read.
 */
export interface GroupedNotice {
  recipientPersonIds?: readonly string[];
  /** What the notice says of each event (migrations 1016 and 1046). */
  events?: ReadonlyArray<{
    eventId: string;
    kind: 'schedule_published' | 'schedule_changed' | 'cancellation';
    before: EventDetails | null;
    after: EventDetails | null;
    reason?: string | null;
    sourceType?: string | null;
    sourceId?: string | null;
    /** Repeated from a grouped notice this one replaces: it is no newer than what was said of it. */
    repeated?: boolean;
  }>;
  /**
   * The grouped notices this one replaces, with the people it replaces each for (`OpenGroups`):
   * everything the older notice still had to tell them is in this one.
   */
  replaces?: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * The scheduling event that is over for this notice's subjects, when the notice is about their
   * own record behind it (a session of theirs that was canceled): what an older notice about the
   * event told somebody for these subjects alone no longer holds and is withdrawn (SPK-COMMS-005).
   */
  endsEventId?: string | null;
}

type SuppressionReason = z.infer<typeof SuppressionReasonSchema>;

/** The people a notice's text names although it is not addressed by them (`aboutPersonIds`). */
function namedBeside(details: unknown): string[] {
  const ids = (details as { aboutPersonIds?: unknown } | null)?.aboutPersonIds;
  return Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : [];
}

const within = (values: readonly string[], of: readonly string[]): boolean =>
  values.every((value) => of.includes(value));

/**
 * Does the newer audience address at least every party the older one does (SPK-COMMS-005,
 * R4-COMMS-AUTOMATION-03)? The same or more subject persons, team entries, explicit persons and
 * staff roles, the roles in a scope that contains the older one's (every facility, or the same).
 */
export function audienceIncludes(newer: Audience, older: Audience): boolean {
  return (
    within(older.subjectPersonIds, newer.subjectPersonIds) &&
    within(older.teamEntryIds, newer.teamEntryIds) &&
    within(older.personIds, newer.personIds) &&
    within(older.staffRoles, newer.staffRoles) &&
    (older.staffRoles.length === 0 ||
      newer.facilityId === null ||
      newer.facilityId === older.facilityId)
  );
}

/**
 * Notifications (SPK-COMMS-002/003/005/006). Lifecycle: composed → queued (recipients resolved
 * from current permissions, delivery requested through the outbox) → dispatched (recipients
 * re-checked, delivery attempts created) or suppressed (obsolete, nobody left to tell). Other
 * modules compose through `composeAndQueueIn` inside their own transaction.
 */
@Injectable()
export class NotificationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(COMMUNICATIONS_POLICY) private readonly policy: CommunicationsPolicy,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly resolver: AudienceResolver,
    private readonly preferences: PreferencesService,
    private readonly people: PeopleService,
    private readonly settings: NotificationSettingsService,
    private readonly channels: Channels,
    private readonly addresses: RecipientAddresses,
    private readonly waiting: WaitingNotices,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Composition (SPK-COMMS-006 step 1)
  // -------------------------------------------------------------------------------------------
  async compose(
    principal: Principal,
    input: ComposeInput,
    correlationId: string | null,
  ): Promise<Notification> {
    return this.uow.run(async ({ trx }) =>
      toNotification(await this.composeIn(trx, principal, { ...input, correlationId })),
    );
  }

  async composeIn(trx: Trx, principal: Principal, input: ComposeInput): Promise<NotificationRow> {
    const organizationId = organizationOf(principal);
    const parsed = ModuleComposeNotificationBody.parse(input);
    if (parsed.protected && parsed.audience.personIds.length > 0) {
      // Invariant 10 / SPK-AT-017: protected content reaches people only through a basis that is
      // re-checked before dispatch (subject persons, team entries, staff roles within a facility);
      // a person named by id carries no authority that could be re-checked.
      throw errors.validation(
        'A protected notice must address people through subject persons, team entries or staff roles, whose authority is re-checked before dispatch; explicit person ids carry no authority.',
        { code: 'PROTECTED_EXPLICIT_RECIPIENT', path: 'audience.personIds' },
      );
    }
    await this.requireAudience(
      principal,
      CommunicationsActions.compose,
      { organizationId, facilityId: parsed.facilityId ?? null },
      parsed.audience,
    );
    if (parsed.facilityId) await this.assertFacility(trx, organizationId, parsed.facilityId);
    const category = this.categoryOf(parsed.kind, parsed.category);
    const id = newId();
    const createdByPersonId = await this.knownPersonId(trx, organizationId, principal.personId);
    await trx
      .insertInto('notifications')
      .values({
        id,
        organization_id: organizationId,
        facility_id: parsed.facilityId ?? null,
        kind: parsed.kind,
        category,
        subject_type: parsed.subject?.type ?? null,
        subject_id: parsed.subject?.id ?? null,
        audience: json(parsed.audience),
        title: parsed.title,
        body: parsed.body,
        details_before: parsed.detailsBefore ? json(parsed.detailsBefore) : null,
        details_after: parsed.detailsAfter ? json(parsed.detailsAfter) : null,
        protected: parsed.protected,
        created_by: json(snapshotActor(principal)),
        created_by_person_id: createdByPersonId,
        source_event_id: input.sourceEventId ?? null,
        scheduled_for: parsed.scheduledFor ? new Date(parsed.scheduledFor) : null,
        supersedes_notification_id: null,
        superseded_by_notification_id: null,
        suppression_reason: null,
        queued_at: null,
        dispatched_at: null,
        suppressed_at: null,
        correlation_id: input.correlationId ?? null,
        operation_id: null,
      })
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: CommunicationsActions.compose.id,
      targetType: 'notification',
      targetId: id,
      afterRevision: 1,
      reason: parsed.reason ?? null,
      correlationId: input.correlationId ?? null,
      details: {
        kind: parsed.kind,
        category,
        protected: parsed.protected,
        subject: parsed.subject ?? null,
      },
    });
    await this.outbox.enqueue(trx, NotificationComposed, {
      organizationId,
      aggregateType: 'notification',
      aggregateId: id,
      payload: {
        notificationId: id,
        kind: parsed.kind,
        category,
        protected: parsed.protected,
      },
      correlationId: input.correlationId ?? null,
    });
    return this.loadOrThrow(trx, organizationId, id);
  }

  /**
   * SPK-COMMS-007: the category follows the policy's binding for the kind; a contradicting one is
   * refused, and a kind the policy leaves open must name its category (DEC-062 pending: the binding
   * is configuration, the refusal is the conservative default).
   */
  private categoryOf(
    kind: NotificationKindValue,
    requested: NotificationCategoryValue | undefined,
  ): NotificationCategoryValue {
    const bound = this.policy.categoryByKind[kind] ?? 'choose';
    if (bound === 'choose') {
      if (!requested) {
        throw errors.validation('This kind of notice must name its category.', {
          code: 'CATEGORY_REQUIRED',
          path: 'category',
          kind,
          allowed: ['operational', 'promotional'],
        });
      }
      return requested;
    }
    if (requested && requested !== bound) {
      throw errors.validation(`A ${kind.replace(/_/g, ' ')} notice is ${bound}.`, {
        code: 'CATEGORY_MISMATCH',
        path: 'category',
        kind,
        category: requested,
        required: bound,
      });
    }
    return bound;
  }

  /** For other modules: compose and queue in the caller's transaction (system or staff principal). */
  async composeAndQueueIn(
    trx: Trx,
    principal: Principal,
    input: ComposeInput,
    grouped: GroupedNotice = {},
  ): Promise<NotificationRow> {
    const composed = await this.composeIn(trx, principal, input);
    if (grouped.events && grouped.events.length > 0) {
      await trx
        .insertInto('notification_events')
        .values(
          grouped.events.map((e) => ({
            organization_id: composed.organization_id,
            notification_id: composed.id,
            event_id: e.eventId,
            kind: e.kind,
            details_before: e.before ? json(e.before) : null,
            details_after: e.after ? json(e.after) : null,
            reason: e.reason || null,
            source_type: e.sourceType ?? null,
            source_id: e.sourceId ?? null,
          })),
        )
        .execute();
    }
    return this.queueIn(
      trx,
      principal,
      composed.id,
      { correlationId: input.correlationId ?? null },
      grouped,
    );
  }

  async composeAndQueue(
    principal: Principal,
    input: ComposeInput,
    correlationId: string | null = null,
  ): Promise<Notification> {
    return this.uow.run(async ({ trx }) =>
      toNotification(await this.composeAndQueueIn(trx, principal, { ...input, correlationId })),
    );
  }

  // -------------------------------------------------------------------------------------------
  // Send (SPK-COMMS-006 step 3): resolve recipients now, supersede obsolete notices, request delivery
  // -------------------------------------------------------------------------------------------
  async send(
    principal: Principal,
    id: string,
    options: QueueOptions,
    correlationId: string | null,
  ): Promise<Notification> {
    return this.uow.run(async ({ trx }) =>
      toNotification(await this.queueIn(trx, principal, id, { ...options, correlationId })),
    );
  }

  async queueIn(
    trx: Trx,
    principal: Principal,
    notificationId: string,
    options: QueueOptions = {},
    grouped: GroupedNotice = {},
  ): Promise<NotificationRow> {
    const organizationId = organizationOf(principal);
    const row = await this.loadForUpdate(trx, organizationId, notificationId);
    if (!row) throw errors.notFound('notification', notificationId);
    await this.requireAudience(
      principal,
      CommunicationsActions.send,
      { id: row.id, organizationId, facilityId: row.facility_id },
      audienceOf(row),
    );
    assertExpectedRevision(options.expectedRevision, row.revision);
    const to = NotificationMachine.next(row.status, 'queue');
    const now = this.clock.now();
    const correlationId = options.correlationId ?? row.correlation_id;

    const resolved = await this.resolver.resolve(organizationId, audienceOf(row), trx);
    const only = grouped.recipientPersonIds ? new Set(grouped.recipientPersonIds) : null;
    const recipients = only ? resolved.filter((r) => only.has(r.personId)) : resolved;
    if (recipients.length === 0) {
      await this.suppress(trx, principal, row, 'no_recipients', null, correlationId);
      return this.loadOrThrow(trx, organizationId, row.id);
    }

    // SPK-COMMS-005: a newer schedule notice makes unsent notices about the same subject obsolete,
    // for the people it reaches (R4-COMMS-AUTOMATION-03).
    const supersedes = await this.supersedeObsolete(
      trx,
      principal,
      row,
      recipients,
      correlationId,
      {
        wholeAudience: only === null,
        eventIds: grouped.events
          ?.filter((e) => e.kind !== 'schedule_published' && !e.repeated)
          .map((e) => e.eventId),
        groups: grouped.replaces,
        endsEventId: grouped.endsEventId ?? null,
      },
    );

    const operationId = await this.operations.create(trx, {
      organizationId,
      kind: 'communications.send_notification',
      requestedBy: principal,
      correlationId,
      input: { notificationId: row.id, recipients: recipients.length },
      status: 'running',
    });
    await trx
      .updateTable('notifications')
      .set({
        status: to,
        queued_at: now,
        operation_id: operationId,
        supersedes_notification_id: supersedes,
        correlation_id: correlationId,
        revision: row.revision + 1,
      })
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .execute();
    await trx
      .insertInto('notification_recipients')
      .values(
        recipients.map((r) => ({
          id: newId(),
          organization_id: organizationId,
          notification_id: row.id,
          person_id: r.personId,
          resolved_basis: r.basis,
          basis_detail: r.basisDetail,
          subject_person_ids: r.subjectPersonIds,
          resolved_at: now,
        })),
      )
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: CommunicationsActions.send.id,
      targetType: 'notification',
      targetId: row.id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      reason: options.reason ?? null,
      correlationId,
      operationId,
      details: { recipients: recipients.length, supersedes, scheduledFor: row.scheduled_for },
    });
    await this.outbox.enqueue(trx, NotificationQueued, {
      organizationId,
      aggregateType: 'notification',
      aggregateId: row.id,
      payload: {
        notificationId: row.id,
        recipientCount: recipients.length,
        scheduledFor: row.scheduled_for ? iso(row.scheduled_for) : null,
        supersedesNotificationId: supersedes,
      },
      correlationId,
      operationId,
    });
    const scheduledFor = row.scheduled_for ? new Date(row.scheduled_for) : null;
    await this.outbox.enqueue(trx, DeliveryRequested, {
      organizationId,
      aggregateType: 'notification',
      aggregateId: row.id,
      payload: { notificationId: row.id },
      correlationId,
      operationId,
      ...(scheduledFor && scheduledFor.getTime() > now.getTime()
        ? { availableAt: scheduledFor }
        : {}),
    });
    return this.loadOrThrow(trx, organizationId, row.id);
  }

  // -------------------------------------------------------------------------------------------
  // Dispatch (outbox handler core): re-check recipients, create attempts (SPK-COMMS-003/004)
  // -------------------------------------------------------------------------------------------
  async dispatch(
    trx: Trx,
    organizationId: string,
    notificationId: string,
    correlationId: string | null,
  ): Promise<void> {
    await this.waiting.lockForDispatch(trx, organizationId);
    const row = await this.loadForUpdate(trx, organizationId, notificationId);
    if (!row || row.status !== 'queued') return; // suppressed meanwhile, or a replay
    const actor = systemPrincipal(organizationId, 'communications.dispatch');
    const now = this.clock.now();
    // SPK-COMMS-005 (R4-COMMS-AUTOMATION-03): a recipient a newer notice reached before this one
    // went out is not sent it at all, on any channel (migration 1011 refuses the attempt too).
    const recipients = await trx
      .selectFrom('notification_recipients')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', row.id)
      .where('status', '=', 'pending')
      .where('superseded_by_notification_id', 'is', null)
      .orderBy('person_id')
      .execute();
    const replaced = await trx
      .selectFrom('notification_recipients')
      .select('superseded_by_notification_id')
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', row.id)
      .where('status', '=', 'pending')
      .where('superseded_by_notification_id', 'is not', null)
      .execute();
    let authorized = 0;
    let revoked = 0;
    let attempts = 0;
    // SPK-COMMS-011 (proposed amendment PA-20): channels the recipient's own topic, mute or
    // quiet-hours choice kept a notice off, or held it on.
    let notSent = 0;
    let held = 0;
    // SPK-COMMS-004: a copy in the app reaches only somebody who can sign in.
    const accounts = await this.people.personsWithActiveAccount(
      organizationId,
      recipients.map((r) => r.person_id),
      trx,
    );
    const outOfReach: string[] = [];
    const audience = audienceOf(row);
    for (const recipient of recipients) {
      // Invariant 10: a protected notice is re-checked against current authority at dispatch time,
      // in the audience's own facility scope (the one resolution used, SPK-COMMS-003).
      const ok = row.protected
        ? await this.resolver.isStillAuthorized(
            organizationId,
            {
              personId: recipient.person_id,
              basis: recipient.resolved_basis,
              basisDetail: recipient.basis_detail,
              subjectPersonIds: recipient.subject_person_ids,
              audience,
            },
            audience.facilityId,
            trx,
          )
        : true;
      if (!ok) {
        await this.revokeRecipient(
          trx,
          row,
          recipient,
          'authority_revoked_before_dispatch',
          correlationId,
        );
        revoked += 1;
        continue;
      }
      await trx
        .updateTable('notification_recipients')
        .set({
          status: RecipientMachine.next(recipient.status, 'authorize'),
          authorized_at: now,
          revision: recipient.revision + 1,
        })
        .where('id', '=', recipient.id)
        .where('revision', '=', recipient.revision)
        .execute();
      authorized += 1;
      const channels = await this.preferences.enabledChannels(
        trx,
        organizationId,
        recipient.person_id,
        row.category,
      );
      // SPK-COMMS-011: the recipient's topic switches, muted participants and quiet hours. Null
      // for a change or cancellation, for a notice outside every topic, and while the
      // organization has not turned the rule on.
      const ruling = await this.settings.rulingFor(trx, organizationId, row, recipient, now);
      const canSignIn = accounts.has(recipient.person_id);
      let sentOutside = false;
      for (const channel of channels) {
        if (this.settings.withholds(ruling, row.category, channel)) {
          await this.settings.recordNotSent(trx, {
            organizationId,
            notificationId: row.id,
            recipientId: recipient.id,
            personId: recipient.person_id,
            channel,
            topic: ruling.topic,
            attemptId: null,
            reason: ruling.notSent.reason,
          });
          notSent += 1;
          continue;
        }
        const attemptId = newId();
        if (channel === 'in_app') {
          // The platform delivers its own in-app channel: delivered is confirmed, not inferred.
          // Without an account nobody can open it: the copy waits (`queued`) until one is linked
          // to the person (WaitingNotices.deliverTo).
          await trx
            .insertInto('delivery_attempts')
            .values({
              id: attemptId,
              organization_id: organizationId,
              notification_id: row.id,
              recipient_id: recipient.id,
              channel,
              provider: 'in_app',
              provider_message_id: null,
              status: canSignIn ? DeliveryAttemptMachine.next('queued', 'deliver') : 'queued',
              queued_at: now,
              ready_at: now,
              locked_until: null,
              attempted_at: canSignIn ? now : null,
              accepted_at: null,
              delivered_at: canSignIn ? now : null,
              failed_at: null,
              read_at: null,
              acknowledged_at: null,
              provider_response: null,
              failure_code: null,
              error: null,
            })
            .execute();
          if (canSignIn) {
            await this.outbox.enqueue(trx, DeliveryDelivered, {
              organizationId,
              aggregateType: 'delivery_attempt',
              aggregateId: attemptId,
              payload: {
                attemptId,
                notificationId: row.id,
                recipientId: recipient.id,
                channel,
                provider: 'in_app',
              },
              correlationId,
            });
          }
        } else {
          // Channel approved for nobody until a provider exists (DEC-020), nor promotional email
          // until it can carry a way out and the postal address (SPK-COMMS-007).
          const provider = this.channels.providerFor(channel, row.category);
          if (!provider) continue;
          // A device is registered from the signed-in app only: without an account a push reaches
          // no one, whatever is configured, so it does not take somebody off the call list.
          if (channel !== 'push' || canSignIn) sentOutside = true;
          const holdUntil = this.settings.holds(ruling, channel) ? ruling.holdUntil : null;
          await trx
            .insertInto('delivery_attempts')
            .values({
              id: attemptId,
              organization_id: organizationId,
              notification_id: row.id,
              recipient_id: recipient.id,
              channel,
              provider: provider.name,
              provider_message_id: null,
              status: 'queued',
              queued_at: now,
              // Inside the recipient's quiet hours the attempt waits for their end; the delivery
              // worker releases it then like any attempt whose time has come.
              ready_at: holdUntil ?? now,
              locked_until: null,
              attempted_at: null,
              accepted_at: null,
              delivered_at: null,
              failed_at: null,
              read_at: null,
              acknowledged_at: null,
              provider_response: null,
              failure_code: null,
              error: null,
            })
            .execute();
          if (holdUntil && ruling) {
            await this.settings.recordHold(trx, {
              organizationId,
              notificationId: row.id,
              recipientId: recipient.id,
              personId: recipient.person_id,
              channel,
              topic: ruling.topic,
              attemptId,
              heldUntil: holdUntil,
            });
            held += 1;
          }
        }
        attempts += 1;
      }
      if (!canSignIn && !sentOutside) outOfReach.push(recipient.id);
    }
    if (authorized === 0) {
      // Nobody left to tell: everyone lost the authority, or a newer notice reached the rest.
      await this.suppress(
        trx,
        actor,
        row,
        revoked > 0 ? 'authority_revoked' : replaced.length > 0 ? 'obsolete' : 'no_recipients',
        revoked > 0 ? null : (replaced[0]?.superseded_by_notification_id ?? null),
        correlationId,
      );
      return;
    }
    await trx
      .updateTable('notifications')
      .set({
        status: NotificationMachine.next(row.status, 'dispatch'),
        dispatched_at: now,
        revision: row.revision + 1,
      })
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .execute();
    // SPK-UX-006: a notice that should not wait and cannot reach somebody is the front desk's.
    if (row.category === 'operational' && this.policy.callWorthyKinds.includes(row.kind)) {
      await this.waiting.raise(trx, row, outOfReach);
    }
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'communications.dispatch',
      targetType: 'notification',
      targetId: row.id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      correlationId,
      operationId: row.operation_id,
      details: {
        authorized,
        revoked,
        superseded: replaced.length,
        attempts,
        ...(notSent > 0 || held > 0 ? { notSentByChoice: notSent, heldForQuietHours: held } : {}),
      },
    });
    await this.outbox.enqueue(trx, NotificationDispatched, {
      organizationId,
      aggregateType: 'notification',
      aggregateId: row.id,
      payload: {
        notificationId: row.id,
        authorizedRecipients: authorized,
        revokedRecipients: revoked,
        attempts,
      },
      correlationId,
      operationId: row.operation_id,
    });
    if (row.operation_id) {
      await this.operations.transition(trx, row.operation_id, 'succeeded', {
        result: { notificationId: row.id, authorized, revoked, attempts },
      });
    }
  }

  /**
   * SPK-IAM-006 / SPK-AT-017: an actor lost a `receive_messages` grant over a subject. Every
   * protected notice still awaiting platform dispatch, or whose external attempts have not yet been
   * handed to a provider, is re-evaluated for that actor; delivered items are not recalled.
   */
  async reevaluateRecipients(
    trx: Trx,
    organizationId: string,
    actorPersonId: string,
    subjectPersonId: string,
    correlationId: string | null,
  ): Promise<{ examined: number; revoked: number }> {
    const rows = await trx
      .selectFrom('notification_recipients as r')
      .innerJoin('notifications as n', (join) =>
        join
          .onRef('n.organization_id', '=', 'r.organization_id')
          .onRef('n.id', '=', 'r.notification_id'),
      )
      .selectAll('r')
      .where('r.organization_id', '=', organizationId)
      .where('r.person_id', '=', actorPersonId)
      .where('r.status', 'in', ['pending', 'authorized'])
      .where('n.protected', '=', true)
      .where('n.status', 'in', ['queued', 'dispatched'])
      .where(sql<boolean>`${subjectPersonId}::uuid = any(r.subject_person_ids)`)
      .orderBy('r.created_at')
      .execute();
    const withdrawn: string[] = [];
    for (const recipient of rows) {
      const notification = await this.loadForUpdate(trx, organizationId, recipient.notification_id);
      if (!notification) continue;
      const audience = audienceOf(notification);
      const still = await this.resolver.isStillAuthorized(
        organizationId,
        {
          personId: recipient.person_id,
          basis: recipient.resolved_basis,
          basisDetail: recipient.basis_detail,
          subjectPersonIds: recipient.subject_person_ids,
          audience,
        },
        audience.facilityId,
        trx,
      );
      if (still) continue;
      if (recipient.status === 'authorized') {
        const unsent = await trx
          .selectFrom('delivery_attempts')
          .select('id')
          .where('recipient_id', '=', recipient.id)
          .where('status', '=', 'queued')
          .where('attempted_at', 'is', null)
          .executeTakeFirst();
        if (!unsent) continue; // everything already handed over: cannot be recalled (SPK-IAM-006)
      }
      await this.revokeRecipient(
        trx,
        notification,
        recipient,
        'authority_revoked_while_queued',
        correlationId,
      );
      withdrawn.push(notification.id);
    }
    // SPK-UX-006: nobody is left to call when the copy that waited was this person's.
    await this.waiting.closeSettled(
      trx,
      organizationId,
      withdrawn,
      'The person this notice was for may no longer receive it.',
    );
    return { examined: rows.length, revoked: withdrawn.length };
  }

  /** Marks the recipient revoked and fails every external attempt not yet handed to a provider. */
  async revokeRecipient(
    trx: Trx,
    notification: NotificationRow,
    recipient: RecipientRow,
    reason: string,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = notification.organization_id;
    const actor = systemPrincipal(organizationId, 'communications.authority_recheck');
    const now = this.clock.now();
    await trx
      .updateTable('notification_recipients')
      .set({
        status: RecipientMachine.next(recipient.status, 'revoke'),
        revoked_at: now,
        revocation_reason: reason,
        revision: recipient.revision + 1,
      })
      .where('id', '=', recipient.id)
      .where('revision', '=', recipient.revision)
      .execute();
    const unsent = await trx
      .selectFrom('delivery_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('recipient_id', '=', recipient.id)
      .where('status', '=', 'queued')
      .where('attempted_at', 'is', null)
      .execute();
    await this.failUnsent(trx, unsent, {
      failureCode: 'RECIPIENT_REVOKED',
      error: `recipient authority revoked before hand-off (${reason})`,
      eventError: reason,
      at: now,
      correlationId,
    });
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'communications.revoke_recipient',
      targetType: 'notification_recipient',
      targetId: recipient.id,
      beforeRevision: recipient.revision,
      afterRevision: recipient.revision + 1,
      reason,
      correlationId,
      details: { notificationId: notification.id, failedAttempts: unsent.length },
    });
    await this.outbox.enqueue(trx, RecipientRevoked, {
      organizationId,
      aggregateType: 'notification',
      aggregateId: notification.id,
      payload: {
        notificationId: notification.id,
        recipientId: recipient.id,
        personId: recipient.person_id,
        reason,
      },
      correlationId,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Reads (staff)
  // -------------------------------------------------------------------------------------------
  async get(principal: Principal, id: string): Promise<Notification> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.uow.reader(), organizationId, id);
    if (!row) throw errors.notFound('notification', id);
    await this.authorization.require(principal, CommunicationsActions.readNotification, {
      type: 'notification',
      id,
      organizationId,
      facilityId: row.facility_id,
    });
    return toNotification(row);
  }

  async list(principal: Principal, query: ListNotificationsQuery): Promise<Page<Notification>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CommunicationsActions.readNotification, {
      type: 'notification',
      organizationId,
      facilityId: query.facilityId ?? null,
    });
    const cursor = decodeCursor(query.cursor, CreatedCursor);
    let q = this.uow
      .reader()
      .selectFrom('notifications')
      .selectAll()
      .select(cursorInstant('notifications.created_at').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1);
    if (query.status) q = q.where('status', '=', query.status);
    if (query.kind) q = q.where('kind', '=', query.kind);
    if (query.facilityId) q = q.where('facility_id', '=', query.facilityId);
    // §4.14 object-level authorization: a facility-scoped staff reader lists only organization-wide
    // notices and notices of their own facilities, the same rows get()/deliveries() would allow.
    // The scope is that of the roles holding the read action (identity-05).
    const scope = listFacilityScope(principal, CommunicationsActions.readNotification);
    if (scope) {
      const facilityIds = [...scope];
      q = q.where((eb) =>
        facilityIds.length > 0
          ? eb.or([eb('facility_id', 'is', null), eb('facility_id', 'in', facilityIds)])
          : eb('facility_id', 'is', null),
      );
    }
    if (cursor) q = q.where(afterCursor('notifications.created_at', 'notifications.id', cursor));
    const rows = await q.execute();
    const items = rows.slice(0, query.limit).map(toNotification);
    const last = rows.length > query.limit ? rows[query.limit - 1] : undefined;
    return {
      items,
      nextCursor: last ? encodeCursor({ createdAt: last.cursor_at, id: last.id }) : null,
    };
  }

  async deliveries(principal: Principal, id: string): Promise<NotificationDeliveries> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.uow.reader(), organizationId, id);
    if (!row) throw errors.notFound('notification', id);
    await this.authorization.require(principal, CommunicationsActions.readNotification, {
      type: 'notification',
      id,
      organizationId,
      facilityId: row.facility_id,
    });
    const reader = this.uow.reader();
    const recipients = await reader
      .selectFrom('notification_recipients')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', id)
      .orderBy('person_id')
      .execute();
    const attempts = await reader
      .selectFrom('delivery_attempts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', id)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    // SPK-UX-006 (COM-02): staff see who each recipient is, by name only (IF-09).
    const names = await this.persons.displayNames(
      organizationId,
      recipients.map((r) => r.person_id),
    );
    return {
      notification: toNotification(row),
      recipients: recipients.map((r) =>
        toRecipient(r, names.get(r.person_id)?.displayName ?? null),
      ),
      attempts: attempts.map(toAttempt),
      preferenceDecisions: await this.settings.decisionsOf(reader, organizationId, id),
    };
  }

  /**
   * What a push notice may say on a locked screen (§4.14, `push-text.ts`): checked against every
   * child the notice is about, whichever family it goes to and whether or not anybody could be
   * told for that child. What staff write to people picked by name or to other staff says nowhere
   * which children it is about, and what they mark as private is not for a locked screen at all:
   * neither shows its words there. Email, text and the inbox keep the whole text. A module whose
   * text names a child it does not address the notice by (whom a payment was for) says so with
   * `aboutPersonIds` in the details.
   */
  async pushWords(notification: NotificationRow): Promise<NoticeWords> {
    const audience = audienceOf(notification);
    const writtenByStaff = (notification.created_by as { kind?: unknown }).kind === 'staff';
    if (
      writtenByStaff &&
      (notification.protected || audience.personIds.length > 0 || audience.staffRoles.length > 0)
    ) {
      return PRIVATE_PUSH_TEXT;
    }
    const recipients = await this.db
      .selectFrom('notification_recipients')
      .select('subject_person_ids')
      .where('organization_id', '=', notification.organization_id)
      .where('notification_id', '=', notification.id)
      .execute();
    const subjects = await this.resolver.subjectsOf(notification.organization_id, audience);
    const names = await this.persons.displayNames(notification.organization_id, [
      ...new Set([
        ...recipients.flatMap((r) => r.subject_person_ids),
        ...subjects.map((s) => s.personId),
        ...namedBeside(notification.details_after),
      ]),
    ]);
    const children = [...names.values()].filter((person) => person.kind === 'child');
    return pushWords(
      notification,
      children.map((child) => child.givenName),
    );
  }

  /** SPK-COMMS-006 step 2: names and a count resolved right now; never a contact list. */
  async previewRecipients(principal: Principal, id: string): Promise<RecipientPreview> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.uow.reader(), organizationId, id);
    if (!row) throw errors.notFound('notification', id);
    await this.requireAudience(
      principal,
      CommunicationsActions.previewRecipients,
      { id, organizationId, facilityId: row.facility_id },
      audienceOf(row),
    );
    const resolved = await this.resolver.resolve(organizationId, audienceOf(row));
    const recipients = [];
    for (const r of resolved) {
      const person = await this.people.loadPerson(this.uow.reader(), organizationId, r.personId);
      recipients.push({
        personId: r.personId,
        displayName: person ? `${person.given_name} ${person.family_name}` : 'Removed person',
        basis: r.basis,
        basisDetail: r.basisDetail,
        subjectPersonIds: r.subjectPersonIds,
      });
    }
    return {
      notificationId: id,
      resolvedAt: iso(this.clock.now()),
      count: recipients.length,
      recipients,
    };
  }

  /**
   * SPK-COMMS-006 while composing (park UI redesign): the audience resolved from current
   * permissions right now (SPK-COMMS-003), counted per channel from each recipient's effective
   * preferences for the category the policy binds the kind to (SPK-COMMS-007). Authorized like a
   * recipient preview of that audience; no name, id or contact detail leaves this method. The
   * channel defaults are an engineering placeholder pending DEC-012 and DEC-062; a channel with no
   * provider (DEC-020) reaches nobody. A person counts as reachable in the app only with an active
   * account, and by email, phone or push only with an address this notice may go to
   * (SPK-COMMS-004: nobody is told "reached" about a family that has no way to receive it).
   */
  async countAudience(principal: Principal, input: AudienceCountInput): Promise<AudienceCount> {
    const organizationId = organizationOf(principal);
    const audience = AudienceSchema.parse(input.audience);
    if (input.protected && audience.personIds.length > 0) {
      throw errors.validation(
        'A protected notice must address people through subject persons, team entries or staff roles, whose authority is re-checked before dispatch; explicit person ids carry no authority.',
        { code: 'PROTECTED_EXPLICIT_RECIPIENT', path: 'audience.personIds' },
      );
    }
    await this.requireAudience(
      principal,
      CommunicationsActions.previewRecipients,
      { organizationId, facilityId: input.facilityId ?? null },
      audience,
    );
    const category = this.categoryOf(input.kind, input.category);
    const reader = this.uow.reader();
    const resolved = await this.resolver.resolve(organizationId, audience);
    const accounts = await this.people.personsWithActiveAccount(
      organizationId,
      resolved.map((r) => r.personId),
    );
    const counts = new Map(
      ALL_CHANNELS.map((channel) => [
        channel,
        {
          channel,
          reachable: 0,
          optedOut: 0,
          offByDefault: 0,
          noProvider: 0,
          noAddress: 0,
          available: this.channels.available(channel, category),
        },
      ]),
    );
    let unreachable = 0;
    for (const { personId, subjectPersonIds } of resolved) {
      const effective = await this.preferences.effective(reader, organizationId, personId);
      let reached = false;
      for (const channel of ALL_CHANNELS) {
        const preference = effective.preferences.find(
          (p) => p.category === category && p.channel === channel,
        );
        const count = counts.get(channel)!;
        if (!preference || !preference.enabled) {
          if (preference?.stored) count.optedOut += 1;
          else count.offByDefault += 1;
        } else if (!count.available) {
          count.noProvider += 1;
        } else if (
          channel === 'in_app'
            ? !accounts.has(personId)
            : (
                await this.addresses.resolve(organizationId, personId, channel, {
                  confirmedOnly: this.addresses.confirmedOnly(
                    { protected: input.protected },
                    { person_id: personId, subject_person_ids: subjectPersonIds },
                  ),
                })
              ).addresses.length === 0
        ) {
          count.noAddress += 1;
        } else {
          count.reachable += 1;
          reached = true;
        }
      }
      if (!reached) unreachable += 1;
    }
    return {
      resolvedAt: iso(this.clock.now()),
      category,
      count: resolved.length,
      unreachable,
      noAccount: resolved.length - accounts.size,
      channels: [...counts.values()],
      pendingDecisions: ['DEC-012', 'DEC-062'],
    };
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------
  /**
   * SPK-COMMS-006 "compose messages against an authorized audience", §4.14: the audience's facility
   * is part of the target, not only the notification's facility tag, so a facility-scoped composer
   * cannot reach another facility's staff; nor can they address a staff role across every facility.
   */
  private async requireAudience(
    principal: Principal,
    action: ActionDefinition,
    target: { id?: string; organizationId: string; facilityId: string | null },
    audience: Audience,
  ): Promise<void> {
    for (const facilityId of new Set([target.facilityId, audience.facilityId])) {
      await this.authorization.require(principal, action, {
        type: 'notification',
        ...target,
        facilityId,
      });
    }
    if (
      listFacilityScope(principal, action) !== null &&
      audience.staffRoles.length > 0 &&
      audience.facilityId === null
    ) {
      throw errors.accessDenied(
        'A facility-scoped composer addresses staff roles within one of their facilities.',
        { action: action.id },
      );
    }
  }

  /**
   * Fails attempts that were never handed to a provider (queued, `attempted_at` null), fenced on
   * that state so an attempt a worker marked for hand-off in the meantime is left to the worker
   * (its provider call is in flight and cannot be recalled). Returns the attempts failed.
   */
  private async failUnsent(
    trx: Trx,
    attempts: Selectable<DeliveryAttemptsTable>[],
    input: {
      failureCode: DeliveryFailureCodeValue;
      error: string;
      eventError: string;
      at: Date;
      correlationId: string | null;
    },
  ): Promise<string[]> {
    const failed: string[] = [];
    for (const attempt of attempts) {
      const updated = await trx
        .updateTable('delivery_attempts')
        .set({
          status: DeliveryAttemptMachine.next(attempt.status, 'fail'),
          failed_at: input.at,
          failure_code: input.failureCode,
          error: input.error,
          revision: attempt.revision + 1,
        })
        .where('id', '=', attempt.id)
        .where('revision', '=', attempt.revision)
        .where('status', '=', 'queued')
        .where('attempted_at', 'is', null)
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) continue;
      failed.push(attempt.id);
      await this.outbox.enqueue(trx, DeliveryFailed, {
        organizationId: attempt.organization_id,
        aggregateType: 'delivery_attempt',
        aggregateId: attempt.id,
        payload: {
          attemptId: attempt.id,
          notificationId: attempt.notification_id,
          recipientId: attempt.recipient_id,
          channel: attempt.channel,
          provider: attempt.provider,
          failureCode: input.failureCode,
          error: input.eventError,
        },
        correlationId: input.correlationId,
      });
    }
    return failed;
  }

  /**
   * SPK-COMMS-005 "suppress obsolete unsent reminders", for the people the newer notice reaches
   * (R4-COMMS-AUTOMATION-03). An older schedule notice about the same subject is obsolete as a
   * whole only when the newer notice covers it (`coverageOf`): it addresses at least the same
   * parties, or it reaches every one of the older notice's remaining recipients. Then an unsent
   * (composed or queued) older notice is suppressed, and a dispatched one points at the newer
   * notice and loses its push/email/SMS attempts not yet handed to a provider.
   *
   * A narrower notice (one team of a fixture, the one family a support operator resends to) never
   * suppresses or marks replaced what other people were told, but nothing stale reaches the
   * people it does reach: each of the older notice's recipients it covers carries the newer
   * notice's id from now on (`notification_recipients.superseded_by_notification_id`, migration
   * 1011). A queued older notice is then never dispatched to them (no in-app, push, email or SMS
   * copy); a dispatched one loses their unsent external attempts, and no hand-off or retry sends
   * it to them later. A composed staff draft covered only in part is left alone (it has no
   * recipients yet; it is resolved when staff send it).
   *
   * An older notice about several events is replaced only for the people named with it
   * (`GroupedNotice.replaces`): the newer notice repeats to them what it said of the other events.
   *
   * A notice about a person's own record behind an event (`GroupedNotice.endsEventId`) covers what
   * was said of the event to those who were told for its subjects alone: a parent whose other child
   * still takes part in the event keeps the older notice.
   */
  private async supersedeObsolete(
    trx: Trx,
    principal: Principal,
    row: NotificationRow,
    recipients: readonly ResolvedRecipient[],
    correlationId: string | null,
    scope: {
      wholeAudience: boolean;
      eventIds?: string[] | undefined;
      groups?: GroupedNotice['replaces'];
      endsEventId?: string | null;
    },
  ): Promise<string | null> {
    if (row.subject_type === null || row.subject_id === null) return null;
    if (!this.policy.supersedingKinds.includes(row.kind)) return null;
    // A notice about several events replaces what was said before about each one it moves or
    // cancels; one it only adds has nothing older.
    const subject = scope.eventIds
      ? { type: 'event', ids: scope.eventIds }
      : { type: row.subject_type, ids: [row.subject_id] };
    if (subject.ids.length === 0) return null;
    const supersedable = [...this.policy.supersedableKinds];
    if (supersedable.length === 0) return null;
    // Told to part of its audience, it covers the people it reaches, not the parties it names.
    const audience = scope.wholeAudience ? audienceOf(row) : null;
    const reached = new Set(recipients.map((r) => r.personId));
    const groups = scope.groups ?? new Map<string, ReadonlySet<string>>();
    const endsEventId = scope.endsEventId ?? null;
    const ended = (old: NotificationRow) =>
      endsEventId !== null && old.subject_type === 'event' && old.subject_id === endsEventId;
    const coverage = (old: NotificationRow) => {
      if (ended(old)) return this.coverageOf(trx, null, reached, old, audienceOf(row));
      const people = groups.get(old.id);
      return people
        ? this.coverageOf(trx, null, new Set([...people].filter((p) => reached.has(p))), old)
        : this.coverageOf(trx, audience, reached, old);
    };
    const olderNotice = (eb: ExpressionBuilder<Database, 'notifications'>) =>
      eb.or([
        eb.and([eb('subject_type', '=', subject.type), eb('subject_id', 'in', subject.ids)]),
        ...(groups.size > 0 ? [eb('id', 'in', [...groups.keys()])] : []),
        ...(endsEventId !== null
          ? [eb.and([eb('subject_type', '=', 'event'), eb('subject_id', '=', endsEventId)])]
          : []),
      ]);
    const now = this.clock.now();
    // Locked, so a dispatch running meanwhile is either finished first (the notice is then handled
    // as dispatched below) or waits for this transaction.
    const obsolete = await trx
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', row.organization_id)
      .where(olderNotice)
      .where('id', '<>', row.id)
      .where('kind', 'in', supersedable)
      .where('status', 'in', ['composed', 'queued'])
      .orderBy('created_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    let supersedes: string | null = null;
    /** Older notices covered only in part: the recipients the newer notice reaches. */
    const partly = new Map<string, { status: string; recipientIds: string[] }>();
    for (const old of obsolete) {
      const covered = await coverage(old);
      if (covered.full) {
        await this.suppress(trx, principal, old, 'obsolete', row.id, correlationId);
        supersedes = old.id;
      } else if (covered.coveredRecipientIds.length > 0) {
        partly.set(old.id, { status: old.status, recipientIds: covered.coveredRecipientIds });
      }
    }
    // Already dispatched notices about the subject point at the newer one so inboxes can show it,
    // and their push/email/SMS attempts not yet handed to a provider are never sent: the stale
    // "moved to 5 pm" must not arrive after the cancellation (SPK-COMMS-005). Delivered in-app items
    // stay; their inbox shows the pointer. An attempt a worker already marked for hand-off is the
    // worker's (fenced in failUnsent; the worker re-checks the pointer under its own lock).
    const dispatched = await trx
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', row.organization_id)
      .where(olderNotice)
      .where('id', '<>', row.id)
      .where('kind', 'in', supersedable)
      .where('status', '=', 'dispatched')
      .where('superseded_by_notification_id', 'is', null)
      .orderBy('created_at')
      .orderBy('id')
      .forUpdate()
      .execute();
    const ids: string[] = [];
    for (const old of dispatched) {
      const covered = await coverage(old);
      if (covered.full) ids.push(old.id);
      else if (covered.coveredRecipientIds.length > 0) {
        partly.set(old.id, { status: old.status, recipientIds: covered.coveredRecipientIds });
      }
    }
    if (ids.length > 0) {
      await trx
        .updateTable('notifications')
        .set({ superseded_by_notification_id: row.id })
        .where('organization_id', '=', row.organization_id)
        .where('id', 'in', ids)
        .execute();
    }
    const coveredRecipientIds = [...partly.values()].flatMap((p) => p.recipientIds);
    if (coveredRecipientIds.length > 0) {
      // The durable per-recipient fact, written before the unsent attempts are read: a retry that
      // holds the recipient's lock commits first and its new attempt is failed below, or it reads
      // the pointer and is refused (migration 1011 refuses the attempt either way).
      await trx
        .updateTable('notification_recipients')
        .set({ superseded_by_notification_id: row.id, superseded_at: now })
        .where('organization_id', '=', row.organization_id)
        .where('id', 'in', coveredRecipientIds)
        .where('superseded_by_notification_id', 'is', null)
        .execute();
    }
    // Nobody is called about what no longer holds; the newer notice raises its own item.
    await this.waiting.close(trx, row.organization_id, ids, 'A newer notice replaced this one.');
    if (ids.length === 0 && coveredRecipientIds.length === 0) return supersedes;
    const unsent = await trx
      .selectFrom('delivery_attempts')
      .selectAll()
      .where('organization_id', '=', row.organization_id)
      .where((eb) =>
        eb.or([
          ...(ids.length > 0 ? [eb('notification_id', 'in', ids)] : []),
          ...(coveredRecipientIds.length > 0
            ? [eb('recipient_id', 'in', coveredRecipientIds)]
            : []),
        ]),
      )
      .where('channel', '<>', 'in_app')
      .where('status', '=', 'queued')
      .where('attempted_at', 'is', null)
      .orderBy('id')
      .forUpdate()
      .execute();
    const failed = await this.failUnsent(trx, unsent, {
      failureCode: 'SUPERSEDED',
      error: `superseded by notification ${row.id} before hand-off`,
      eventError: `superseded by notification ${row.id}`,
      at: now,
      correlationId,
    });
    const failedOf = (notificationId: string): string[] =>
      failed.filter((a) => unsent.find((u) => u.id === a)?.notification_id === notificationId);
    for (const id of ids) {
      await this.audit.record(trx, {
        organizationId: row.organization_id,
        actor: principal,
        action: 'communications.notification_superseded',
        targetType: 'notification',
        targetId: id,
        reason: 'obsolete',
        correlationId,
        details: { supersededBy: row.id, failedAttemptIds: failedOf(id) },
      });
    }
    for (const [id, { status, recipientIds }] of partly) {
      // The older notice stands for everyone else: no notification pointer. The covered people
      // are named; a queued notice is never sent to them, a dispatched one sends them nothing more.
      await this.audit.record(trx, {
        organizationId: row.organization_id,
        actor: principal,
        action: 'communications.notification_superseded_for_recipients',
        targetType: 'notification',
        targetId: id,
        reason: 'obsolete',
        correlationId,
        details: {
          supersededBy: row.id,
          notificationStatus: status,
          recipientIds,
          failedAttemptIds: failedOf(id),
        },
      });
    }
    return supersedes;
  }

  /**
   * Does the newer notice (its audience and the people it resolved to now) cover an older one?
   * Fully when it addresses at least the older notice's parties (`audienceIncludes`: a person who
   * left the roster since is no longer one of them), or when it reaches every person the older
   * notice is still to tell (still unresolved for a composed notice: resolved now, from current
   * permissions; for a queued or dispatched one, its recipients neither revoked nor already
   * replaced by another notice). Otherwise only the recipients it reaches are covered (none for a
   * composed notice, which has no recipients yet). With `onBehalfOf`, a recipient counts as reached
   * only when everyone the older notice was sent to them for is one of its subjects.
   */
  private async coverageOf(
    trx: Trx,
    newer: Audience | null,
    reached: ReadonlySet<string>,
    old: NotificationRow,
    onBehalfOf?: Audience,
  ): Promise<{ full: boolean; coveredRecipientIds: string[] }> {
    const covers = (personId: string, subjects: readonly string[]): boolean =>
      reached.has(personId) &&
      (!onBehalfOf || (subjects.length > 0 && within(subjects, onBehalfOf.subjectPersonIds)));
    if (newer && audienceIncludes(newer, audienceOf(old)))
      return { full: true, coveredRecipientIds: [] };
    if (old.status === 'composed') {
      const resolved = await this.resolver.resolve(old.organization_id, audienceOf(old), trx);
      return {
        full: resolved.every((r) => covers(r.personId, r.subjectPersonIds)),
        coveredRecipientIds: [],
      };
    }
    const rows = await trx
      .selectFrom('notification_recipients')
      .select(['id', 'person_id', 'subject_person_ids'])
      .where('organization_id', '=', old.organization_id)
      .where('notification_id', '=', old.id)
      .where('status', '<>', 'revoked')
      .where('superseded_by_notification_id', 'is', null)
      .orderBy('id')
      .execute();
    const covered = rows.filter((r) => covers(r.person_id, r.subject_person_ids)).map((r) => r.id);
    return { full: covered.length === rows.length, coveredRecipientIds: covered };
  }

  private async suppress(
    trx: Trx,
    actor: Principal,
    row: NotificationRow,
    reason: SuppressionReason,
    supersededBy: string | null,
    correlationId: string | null,
  ): Promise<void> {
    const now = this.clock.now();
    await trx
      .updateTable('notifications')
      .set({
        status: NotificationMachine.next(row.status, 'suppress'),
        suppressed_at: now,
        suppression_reason: reason,
        superseded_by_notification_id: supersededBy ?? row.superseded_by_notification_id,
        revision: row.revision + 1,
      })
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId: row.organization_id,
      actor,
      action: 'communications.suppress',
      targetType: 'notification',
      targetId: row.id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      reason,
      correlationId,
      operationId: row.operation_id,
      details: { supersededBy },
    });
    await this.outbox.enqueue(trx, NotificationSuppressed, {
      organizationId: row.organization_id,
      aggregateType: 'notification',
      aggregateId: row.id,
      payload: { notificationId: row.id, reason, supersededByNotificationId: supersededBy },
      correlationId,
      operationId: row.operation_id,
    });
    if (row.operation_id) {
      await this.operations.transition(trx, row.operation_id, 'succeeded', {
        result: { notificationId: row.id, suppressed: reason, supersededBy },
      });
    }
  }

  private async assertFacility(trx: Trx, organizationId: string, facilityId: string) {
    const facility = await trx
      .selectFrom('facilities')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', facilityId)
      .executeTakeFirst();
    if (!facility) throw errors.notFound('facility', facilityId);
  }

  private async knownPersonId(
    trx: Trx,
    organizationId: string,
    personId: string | null,
  ): Promise<string | null> {
    if (!personId) return null;
    const person = await this.persons.findPerson(organizationId, personId, trx);
    return person ? person.id : null;
  }

  async load(db: Db | Trx, organizationId: string, id: string): Promise<NotificationRow | null> {
    const row = await db
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return row ?? null;
  }

  private async loadForUpdate(trx: Trx, organizationId: string, id: string) {
    const row = await trx
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    return row ?? null;
  }

  private async loadOrThrow(db: Db | Trx, organizationId: string, id: string) {
    const row = await this.load(db, organizationId, id);
    if (!row) throw errors.notFound('notification', id);
    return row;
  }
}
