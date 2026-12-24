import { defineEvent, EventDetailsSchema, z } from '@sportspark/contracts';

/**
 * Scheduling domain events (§4.12). Schedule notices carry the old and new practical details so
 * communications can show "was / now" (SPK-COMMS-005) and suppress obsolete reminders.
 */
export const EventChangeKind = z.enum([
  'created',
  'published',
  'moved',
  'resized',
  'resource_changed',
  'updated',
  'canceled',
]);
export type EventChangeKind = z.infer<typeof EventChangeKind>;

export const EventChanged = defineEvent(
  'scheduling.event_changed',
  z.object({
    eventId: z.uuid(),
    facilityId: z.uuid(),
    change: EventChangeKind,
    before: EventDetailsSchema.nullable(),
    after: EventDetailsSchema.nullable(),
    sourceType: z.string().nullable(),
    sourceId: z.uuid().nullable(),
    seriesId: z.uuid().nullable(),
    /** Parties committed to the event (teams, people, equipment) for audience resolution. */
    commitments: z.array(
      z.object({ partyType: z.enum(['team', 'person', 'equipment']), partyId: z.uuid() }),
    ),
    publicationId: z.uuid().nullable(),
    closureId: z.uuid().nullable(),
    reason: z.string().nullable(),
    /**
     * The event's revision after this change. The outbox does not order events per aggregate (a
     * retried delivery can arrive after a newer one), so projections compare it and never apply
     * an older change (§4.12, §4.6). Optional only for events enqueued before it was carried.
     */
    revision: z.number().int().positive().optional(),
    /**
     * Set when this change is one of several made together (a published draft, a whole series, the
     * events one closure called off):
     * `scheduling.events_changed_together` carries them all, so people are told once about the group
     * and not once per event (SPK-COMMS-002, SPK-COMMS-005). Absent or null for a change on its own.
     */
    groupId: z.uuid().nullable().optional(),
  }),
);

/**
 * Several events changed in one decision (SPK-COMMS-002 "schedule publication or change"): a draft
 * was published, a series was created, edited or canceled, a closure called its events off. Each
 * change is also its own
 * `scheduling.event_changed` for the records that follow single events; this one is for telling
 * people, once.
 */
export const EventsChangedTogether = defineEvent(
  'scheduling.events_changed_together',
  z.object({
    groupId: z.uuid(),
    facilityId: z.uuid(),
    /** The publication this was, when it was one; null for a series or a closure. */
    publicationId: z.uuid().nullable(),
    reason: z.string().nullable(),
    changes: z.array(
      z.object({
        eventId: z.uuid(),
        change: EventChangeKind,
        before: EventDetailsSchema.nullable(),
        after: EventDetailsSchema.nullable(),
        commitments: z.array(
          z.object({ partyType: z.enum(['team', 'person', 'equipment']), partyId: z.uuid() }),
        ),
        revision: z.number().int().positive(),
        /** The record the event belongs to (a league game, a class session), as in `event_changed`. */
        sourceType: z.string().nullable(),
        sourceId: z.uuid().nullable(),
      }),
    ),
  }),
);

export const SchedulePublished = defineEvent(
  'scheduling.schedule_published',
  z.object({
    publicationId: z.uuid(),
    draftId: z.uuid(),
    facilityId: z.uuid(),
    eventIds: z.array(z.uuid()),
    changes: z.array(z.object({ sequence: z.number().int(), kind: z.string(), eventId: z.uuid() })),
    remainingObligations: z.array(
      z.object({
        code: z.string(),
        message: z.string(),
        owner: z.string(),
        deadline: z.string().nullable(),
      }),
    ),
  }),
);

export const ClosureApplied = defineEvent(
  'scheduling.closure_applied',
  z.object({
    closureId: z.uuid(),
    facilityId: z.uuid(),
    resourceId: z.uuid().nullable(),
    interval: z.object({ start: z.string(), end: z.string() }),
    reason: z.string(),
    source: z.enum(['manual', 'maintenance', 'holiday']),
    mode: z.enum(['cancel_affected', 'leave_for_resolution']),
    canceledEventIds: z.array(z.uuid()),
    unresolvedEventIds: z.array(z.uuid()),
    sourceRecords: z.array(
      z.object({ sourceType: z.string(), sourceId: z.uuid(), eventIds: z.array(z.uuid()) }),
    ),
  }),
);

export const ClosureLifted = defineEvent(
  'scheduling.closure_lifted',
  z.object({
    closureId: z.uuid(),
    facilityId: z.uuid(),
    resourceId: z.uuid().nullable(),
    interval: z.object({ start: z.string(), end: z.string() }),
  }),
);

/**
 * SCH-01, IF-12 (SPK-FAC-003): a pending closure was withdrawn before it ever applied, so it never
 * affected availability. Dispatched with no handler yet.
 */
export const ClosureWithdrawn = defineEvent(
  'scheduling.closure_withdrawn',
  z.object({
    closureId: z.uuid(),
    facilityId: z.uuid(),
    resourceId: z.uuid().nullable(),
    interval: z.object({ start: z.string(), end: z.string() }),
    source: z.enum(['manual', 'maintenance', 'holiday']),
    reason: z.string(),
  }),
);

/**
 * SPK-SCHED-011 (proposed amendment PA-18): a slot hold ended, so its range is free again (or, when
 * consumed, belongs to the record named). Dispatched with no handler yet.
 */
export const SlotHoldEnded = defineEvent(
  'scheduling.slot_hold_ended',
  z.object({
    slotHoldId: z.uuid(),
    facilityId: z.uuid(),
    resourceId: z.uuid(),
    outcome: z.enum(['released', 'expired', 'consumed']),
    consumedBy: z.object({ type: z.string(), id: z.uuid() }).nullable(),
  }),
);

export const SchedulingEvents = {
  SlotHoldEnded,
  EventChanged,
  EventsChangedTogether,
  SchedulePublished,
  ClosureApplied,
  ClosureLifted,
  ClosureWithdrawn,
};

/** SPK-SCHED-010 (proposed amendment PA-06): a facility's public schedule was enabled or disabled. */
export const PublicScheduleViewChanged = defineEvent(
  'scheduling.public_schedule_view_changed',
  z.object({ facilityId: z.uuid(), enabled: z.boolean(), revision: z.number().int() }),
);
