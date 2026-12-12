import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type DeliveryChannelValue,
  type DeliveryPreferenceDecision,
  type NotificationCategoryValue,
  type NotificationKindValue,
  type NotificationParticipantSetting,
  type NotificationQuietHours,
  type NotificationSettings,
  type NotificationTopicSetting,
  type NotificationTopicValue,
  type Principal,
  type UpdateNotificationSettingsInput,
} from '@sportspark/contracts';
import { json, type Db } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  FacilityDirectory,
  Outbox,
  UnitOfWork,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { CommunicationsActions } from '../communications.actions';
import { NotificationSettingsChanged } from '../communications.events';
import {
  ALL_TOPICS,
  COMMUNICATIONS_POLICY,
  EXTERNAL_CHANNELS,
  isLockedPreference,
  topicOf,
  type CommunicationsPolicy,
  type SwitchableTopic,
} from '../communications.policy';
import { iso, organizationOf, personOf } from '../communications.shared';
import { PreferencesService } from './preferences.service';
import { minuteOf, quietHoursEnd, timeOf } from './quiet-hours';

export const NOTIFICATION_TOPICS_CAPABILITY = 'notification_topics' as const;

/** The topics kept in `notification_topic_preferences`; `new_programs` is SPK-COMMS-007's rows. */
type StoredTopic = Exclude<SwitchableTopic, 'new_programs'>;
const isStoredTopic = (topic: NotificationTopicValue): topic is StoredTopic =>
  topic === 'reminders' || topic === 'coach_requests' || topic === 'results';

/** The notice and the recipient a ruling is about (rows, or the fields of them it reads). */
export interface RulingNotice {
  kind: NotificationKindValue;
  category: NotificationCategoryValue;
}
export interface RulingRecipient {
  person_id: string;
  subject_person_ids: readonly string[];
}

/**
 * What the recipient's own choices say about one notice right now (SPK-COMMS-011):
 * - `notSent`: the notice is not sent on any channel a person may switch (its topic is off, or
 *   every participant it is about is muted);
 * - `holdUntil`: push, email and text wait until this instant (the end of the quiet hours).
 */
export interface DeliveryRuling {
  topic: SwitchableTopic;
  notSent: { reason: 'topic_off' | 'participant_muted' } | null;
  holdUntil: Date | null;
}

interface DecisionFact {
  organizationId: string;
  notificationId: string;
  recipientId: string;
  personId: string;
  channel: DeliveryChannelValue;
  topic: SwitchableTopic;
  attemptId: string | null;
}

/**
 * SPK-COMMS-011 (proposed amendment PA-20; capability `notification_topics`, DEC-124; handoff
 * M 4c): what a person chooses about the notices they get, and what delivery does with it.
 *
 * - Topics: `changes` is locked on. `reminders`, `coach_requests` and `results` are stored here;
 *   `new_programs` is the promotional category of SPK-COMMS-007 and is read from and written to
 *   `communication_preferences` through `PreferencesService`, so there is one fact, not two.
 * - A mute per participant the person receives notices for (`receive_messages`, checked by the
 *   kernel when muting; un-muting never needs it).
 * - Quiet hours on the clock of a stored facility (SPK-SCHED-008).
 *
 * Delivery asks `rulingFor` when dispatch creates the attempts and again inside the hand-off
 * claim, so a choice made while an attempt waits is honoured. Only notices of a topic a person
 * may switch are ever ruled on: `changes` and every notice outside the topics pass untouched. The
 * operational in-app notice is never withheld (SPK-COMMS-007, migration 1000).
 *
 * While the organization's switch is off nothing here affects delivery, and nothing new is
 * stored: the read answers what is stored (or the defaults), the command is refused.
 *
 * Merged persons (SPK-IAM-007): choices are read for the recipient's own person id only; a merged
 * record's choices are not carried to the survivor (recorded as debt in the module README).
 */
@Injectable()
export class NotificationSettingsService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(COMMUNICATIONS_POLICY) private readonly policy: CommunicationsPolicy,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly facilities: FacilityDirectory,
    private readonly preferences: PreferencesService,
  ) {}

  async getMine(principal: Principal): Promise<NotificationSettings> {
    const organizationId = organizationOf(principal);
    const personId = personOf(principal);
    await this.authorizeSelf(principal, organizationId, personId);
    return this.read(this.uow.reader(), principal, organizationId, personId);
  }

  async updateMine(
    principal: Principal,
    input: UpdateNotificationSettingsInput,
    correlationId: string | null,
  ): Promise<NotificationSettings> {
    const organizationId = organizationOf(principal);
    const personId = personOf(principal);
    await this.authorizeSelf(principal, organizationId, personId);
    // Muting is decided against the kernel's current authority before the transaction (§4.14);
    // un-muting needs none, so a person can always undo a mute they made.
    for (const participant of input.participants ?? []) {
      if (participant.personId === personId) {
        throw errors.validation('Nobody mutes their own notices; switch topics off instead.', {
          path: 'participants',
          personId: participant.personId,
        });
      }
      if (!participant.muted) continue;
      await this.authorization.require(principal, CommunicationsActions.muteParticipant, {
        type: 'person',
        id: participant.personId,
        organizationId,
        subjectPersonIds: [participant.personId],
        protected: true,
      });
    }
    return this.uow.run(async ({ trx }) => {
      // A new commitment of the proposed rule: refused while the organization has not turned it on.
      await this.capabilities.require(organizationId, NOTIFICATION_TOPICS_CAPABILITY, trx);
      const actor = json(snapshotActor(principal));
      const changed: Record<string, unknown> = {};

      for (const { topic, enabled } of input.topics ?? []) {
        if (topic === 'new_programs') {
          // The promotional category of SPK-COMMS-007: on restores the organization's default
          // channels for it, off switches every promotional channel off.
          await this.preferences.setPromotionalIn(
            trx,
            principal,
            organizationId,
            personId,
            enabled,
          );
          continue;
        }
        await trx
          .insertInto('notification_topic_preferences')
          .values({
            id: newId(),
            organization_id: organizationId,
            person_id: personId,
            topic,
            enabled,
            updated_by: actor,
          })
          .onConflict((oc) =>
            oc.columns(['organization_id', 'person_id', 'topic']).doUpdateSet((eb) => ({
              enabled,
              updated_by: actor,
              revision: eb('notification_topic_preferences.revision', '+', 1),
            })),
          )
          .execute();
      }
      if (input.topics) changed.topics = input.topics;

      for (const { personId: participantId, muted } of input.participants ?? []) {
        if (!muted) {
          // Un-muting changes a stored mute only; with none stored there is nothing to undo.
          await trx
            .updateTable('notification_participant_mutes')
            .set((eb) => ({ muted: false, updated_by: actor, revision: eb('revision', '+', 1) }))
            .where('organization_id', '=', organizationId)
            .where('person_id', '=', personId)
            .where('participant_person_id', '=', participantId)
            .where('muted', '=', true)
            .execute();
          continue;
        }
        await trx
          .insertInto('notification_participant_mutes')
          .values({
            id: newId(),
            organization_id: organizationId,
            person_id: personId,
            participant_person_id: participantId,
            muted: true,
            updated_by: actor,
          })
          .onConflict((oc) =>
            oc
              .columns(['organization_id', 'person_id', 'participant_person_id'])
              .doUpdateSet((eb) => ({
                muted: true,
                updated_by: actor,
                revision: eb('notification_participant_mutes.revision', '+', 1),
              })),
          )
          .execute();
      }
      // §4.14: which child a parent muted stays out of the audit details' free text; ids only.
      if (input.participants) changed.participants = input.participants;

      if (input.quietHours) {
        changed.quietHours = await this.writeQuietHours(
          trx,
          organizationId,
          personId,
          input.quietHours,
          actor,
        );
      }

      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: CommunicationsActions.manageNotificationSettings.id,
        targetType: 'notification_settings',
        targetId: personId,
        reason: input.reason ?? null,
        correlationId,
        details: changed,
      });
      await this.outbox.enqueue(trx, NotificationSettingsChanged, {
        organizationId,
        aggregateType: 'notification_settings',
        aggregateId: personId,
        payload: {
          personId,
          topics: (input.topics ?? []).map((t) => t.topic),
          participants: (input.participants ?? []).length,
          quietHours: input.quietHours !== undefined,
        },
        correlationId,
      });
      return this.read(trx, principal, organizationId, personId);
    });
  }

  private async writeQuietHours(
    trx: Trx,
    organizationId: string,
    personId: string,
    input: NonNullable<UpdateNotificationSettingsInput['quietHours']>,
    actor: ReturnType<typeof json>,
  ): Promise<Record<string, unknown>> {
    const stored = await trx
      .selectFrom('notification_quiet_hours')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .forUpdate()
      .executeTakeFirst();
    const startMinute = input.start
      ? minuteOf(input.start)
      : (stored?.start_minute ?? minuteOf(this.policy.quietHoursDefault.start));
    const endMinute = input.end
      ? minuteOf(input.end)
      : (stored?.end_minute ?? minuteOf(this.policy.quietHoursDefault.end));
    if (startMinute === endMinute) {
      throw errors.validation('Quiet hours need a start and an end that differ.', {
        path: 'quietHours',
      });
    }
    const facilityId =
      input.facilityId ?? stored?.facility_id ?? (await this.onlyFacility(trx, organizationId));
    if (!facilityId) {
      throw errors.validation('Name the facility whose clock the quiet hours follow.', {
        code: 'FACILITY_REQUIRED',
        path: 'quietHours.facilityId',
      });
    }
    const facility = (await this.facilities.describe(organizationId, [facilityId], trx)).get(
      facilityId,
    );
    if (!facility) throw errors.notFound('facility', facilityId);
    if (stored) {
      await trx
        .updateTable('notification_quiet_hours')
        .set({
          enabled: input.enabled,
          start_minute: startMinute,
          end_minute: endMinute,
          facility_id: facilityId,
          updated_by: actor,
          revision: stored.revision + 1,
        })
        .where('id', '=', stored.id)
        .where('revision', '=', stored.revision)
        .execute();
    } else {
      await trx
        .insertInto('notification_quiet_hours')
        .values({
          id: newId(),
          organization_id: organizationId,
          person_id: personId,
          facility_id: facilityId,
          enabled: input.enabled,
          start_minute: startMinute,
          end_minute: endMinute,
          updated_by: actor,
        })
        // Two first saves at once: the later one waits here and then writes its own choice.
        .onConflict((oc) =>
          oc.columns(['organization_id', 'person_id']).doUpdateSet((eb) => ({
            enabled: input.enabled,
            start_minute: startMinute,
            end_minute: endMinute,
            facility_id: facilityId,
            updated_by: actor,
            revision: eb('notification_quiet_hours.revision', '+', 1),
          })),
        )
        .execute();
    }
    return {
      enabled: input.enabled,
      start: timeOf(startMinute),
      end: timeOf(endMinute),
      facilityId,
    };
  }

  /** The organization's facility when it has exactly one that is not archived. */
  private async onlyFacility(trx: Trx, organizationId: string): Promise<string | null> {
    const list = await this.facilities.list(organizationId, {}, trx);
    return list.length === 1 ? (list[0]?.id ?? null) : null;
  }

  private async read(
    db: Db | Trx,
    principal: Principal,
    organizationId: string,
    personId: string,
  ): Promise<NotificationSettings> {
    const topicRows = await db
      .selectFrom('notification_topic_preferences')
      .select(['topic', 'enabled', 'updated_at'])
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .execute();
    const effective = await this.preferences.effective(db, organizationId, personId);
    const promotional = effective.preferences.filter((p) => p.category === 'promotional');
    const promotionalUpdated = promotional
      .map((p) => p.updatedAt)
      .filter((value): value is string => value !== null)
      .sort()
      .at(-1);
    const topics: NotificationTopicSetting[] = ALL_TOPICS.map((topic) => {
      const kinds = this.kindsOf(topic);
      if (topic === 'changes') {
        return { topic, enabled: true, locked: true, kinds, updatedAt: null };
      }
      if (topic === 'new_programs') {
        return {
          topic,
          enabled: promotional.some((p) => p.enabled),
          locked: false,
          kinds,
          updatedAt: promotionalUpdated ?? null,
        };
      }
      const row = topicRows.find((r) => r.topic === topic);
      return {
        topic,
        enabled: row?.enabled ?? true,
        locked: false,
        kinds,
        updatedAt: row ? iso(row.updated_at) : null,
      };
    });

    // Who may be muted is what the kernel says the person receives notices for right now.
    const mutable = (
      await this.authorization.customerSubjects(principal, CommunicationsActions.muteParticipant)
    ).filter((id) => id !== personId);
    const muteRows = await db
      .selectFrom('notification_participant_mutes')
      .select(['participant_person_id', 'muted', 'updated_at'])
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .execute();
    const participantIds = [
      ...new Set([
        ...mutable,
        // A mute that outlived the authority is still listed, so it can be undone.
        ...muteRows.filter((r) => r.muted).map((r) => r.participant_person_id),
      ]),
    ].sort();
    const participants: NotificationParticipantSetting[] = participantIds.map((id) => {
      const row = muteRows.find((r) => r.participant_person_id === id);
      return {
        personId: id,
        muted: row?.muted ?? false,
        canMute: mutable.includes(id),
        updatedAt: row ? iso(row.updated_at) : null,
      };
    });

    return {
      personId,
      topics,
      participants,
      quietHours: await this.readQuietHours(db, organizationId, personId),
    };
  }

  private async readQuietHours(
    db: Db | Trx,
    organizationId: string,
    personId: string,
  ): Promise<NotificationQuietHours> {
    const row = await db
      .selectFrom('notification_quiet_hours')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .executeTakeFirst();
    if (!row) {
      return {
        enabled: false,
        start: this.policy.quietHoursDefault.start,
        end: this.policy.quietHoursDefault.end,
        facilityId: null,
        timezone: null,
        stored: false,
        updatedAt: null,
      };
    }
    const facility = (await this.facilities.describe(organizationId, [row.facility_id], db)).get(
      row.facility_id,
    );
    return {
      enabled: row.enabled,
      start: timeOf(row.start_minute),
      end: timeOf(row.end_minute),
      facilityId: row.facility_id,
      timezone: facility?.timezone ?? null,
      stored: true,
      updatedAt: iso(row.updated_at),
    };
  }

  /** The notice kinds the policy puts under a topic (for the read; `new_programs` is a category). */
  private kindsOf(topic: NotificationTopicValue): NotificationKindValue[] {
    if (topic === 'new_programs') {
      return (Object.keys(this.policy.categoryByKind) as NotificationKindValue[])
        .filter((kind) => this.policy.categoryByKind[kind] !== 'operational')
        .sort();
    }
    return (Object.keys(this.policy.topicByKind) as NotificationKindValue[])
      .filter((kind) => this.policy.topicByKind[kind] === topic)
      .sort();
  }

  // -------------------------------------------------------------------------------------------
  // Delivery (called by dispatch, the hand-off claim and a staff retry)
  // -------------------------------------------------------------------------------------------

  /**
   * What the recipient's choices say about this notice at `now`; null when they say nothing (the
   * switch is off, the notice is a change or outside every topic, or nothing applies).
   */
  async rulingFor(
    db: Db | Trx,
    organizationId: string,
    notice: RulingNotice,
    recipient: RulingRecipient,
    now: Date,
  ): Promise<DeliveryRuling | null> {
    const topic = topicOf(this.policy, notice.kind, notice.category);
    if (topic === null || topic === 'changes') return null;
    if (!(await this.capabilities.isEnabled(organizationId, NOTIFICATION_TOPICS_CAPABILITY, db))) {
      return null;
    }
    let notSent: DeliveryRuling['notSent'] = null;
    if (isStoredTopic(topic)) {
      const row = await db
        .selectFrom('notification_topic_preferences')
        .select('enabled')
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', recipient.person_id)
        .where('topic', '=', topic)
        .executeTakeFirst();
      if (row && !row.enabled) notSent = { reason: 'topic_off' };
    }
    if (!notSent && (await this.everyParticipantMuted(db, organizationId, recipient))) {
      notSent = { reason: 'participant_muted' };
    }
    if (notSent) return { topic, notSent, holdUntil: null };

    const quiet = await db
      .selectFrom('notification_quiet_hours')
      .select(['facility_id', 'start_minute', 'end_minute'])
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', recipient.person_id)
      .where('enabled', '=', true)
      .executeTakeFirst();
    if (!quiet) return null;
    const facility = (await this.facilities.describe(organizationId, [quiet.facility_id], db)).get(
      quiet.facility_id,
    );
    if (!facility) return null;
    const holdUntil = quietHoursEnd(now, quiet.start_minute, quiet.end_minute, facility.timezone);
    return holdUntil ? { topic, notSent: null, holdUntil } : null;
  }

  /**
   * A notice is muted for a recipient when it reaches them only for participants they have muted:
   * it is about someone other than the recipient, not about the recipient themself, and every
   * such participant is muted.
   */
  private async everyParticipantMuted(
    db: Db | Trx,
    organizationId: string,
    recipient: RulingRecipient,
  ): Promise<boolean> {
    const subjects = [...new Set(recipient.subject_person_ids)];
    if (subjects.length === 0 || subjects.includes(recipient.person_id)) return false;
    const muted = await db
      .selectFrom('notification_participant_mutes')
      .select('participant_person_id')
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', recipient.person_id)
      .where('participant_person_id', 'in', subjects)
      .where('muted', '=', true)
      .execute();
    return muted.length === subjects.length;
  }

  /** Whether a ruling withholds this channel: every channel but the mandatory in-app notice. */
  withholds(
    ruling: DeliveryRuling | null,
    category: NotificationCategoryValue,
    channel: DeliveryChannelValue,
  ): ruling is DeliveryRuling & { notSent: NonNullable<DeliveryRuling['notSent']> } {
    return !!ruling?.notSent && !isLockedPreference(category, channel);
  }

  /** Whether a ruling holds this channel: push, email and text only. */
  holds(
    ruling: DeliveryRuling | null,
    channel: DeliveryChannelValue,
  ): ruling is DeliveryRuling & { holdUntil: Date } {
    return !!ruling?.holdUntil && (EXTERNAL_CHANNELS as readonly string[]).includes(channel);
  }

  /** The fact that a channel was not used (written once per recipient and channel, or attempt). */
  async recordNotSent(
    trx: Trx,
    fact: DecisionFact & { reason: 'topic_off' | 'participant_muted' },
  ): Promise<void> {
    await trx
      .insertInto('delivery_preference_decisions')
      .values({
        id: newId(),
        organization_id: fact.organizationId,
        notification_id: fact.notificationId,
        recipient_id: fact.recipientId,
        person_id: fact.personId,
        channel: fact.channel,
        decision: 'not_sent',
        reason: fact.reason,
        topic: fact.topic,
        delivery_attempt_id: fact.attemptId,
        held_until: null,
        decided_at: this.clock.now(),
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /** The fact that an attempt waits for the end of the quiet hours (once per attempt and end). */
  async recordHold(
    trx: Trx,
    fact: DecisionFact & { attemptId: string; heldUntil: Date },
  ): Promise<void> {
    await trx
      .insertInto('delivery_preference_decisions')
      .values({
        id: newId(),
        organization_id: fact.organizationId,
        notification_id: fact.notificationId,
        recipient_id: fact.recipientId,
        person_id: fact.personId,
        channel: fact.channel,
        decision: 'held',
        reason: 'quiet_hours',
        topic: fact.topic,
        delivery_attempt_id: fact.attemptId,
        held_until: fact.heldUntil,
        decided_at: this.clock.now(),
      })
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  /** Staff read (SPK-UX-006): the decisions recorded for one notice, oldest first. */
  async decisionsOf(
    db: Db | Trx,
    organizationId: string,
    notificationId: string,
  ): Promise<DeliveryPreferenceDecision[]> {
    const rows = await db
      .selectFrom('delivery_preference_decisions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('notification_id', '=', notificationId)
      .orderBy('decided_at')
      .orderBy('id')
      .execute();
    return rows.map((row) => ({
      id: row.id,
      recipientId: row.recipient_id,
      channel: row.channel,
      decision: row.decision,
      reason: row.reason,
      topic: row.topic,
      attemptId: row.delivery_attempt_id,
      heldUntil: row.held_until ? iso(row.held_until) : null,
      decidedAt: iso(row.decided_at),
    }));
  }

  private async authorizeSelf(
    principal: Principal,
    organizationId: string,
    personId: string,
  ): Promise<void> {
    await this.authorization.require(principal, CommunicationsActions.manageNotificationSettings, {
      type: 'notification_settings',
      id: personId,
      organizationId,
      subjectPersonIds: [personId],
      protected: true,
    });
  }
}
