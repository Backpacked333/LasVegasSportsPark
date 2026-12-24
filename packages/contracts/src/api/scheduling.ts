import { z } from '../zod';
import { CommandMetaSchema, Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { IanaTimezone, Instant, IntervalSchema } from '../time';

/**
 * Scheduling API contract (specification §3.7 SPK-SCHED-001..009, §3.8 SPK-FIX-005, §4.8).
 * Organization scope always comes from the principal; facility ids in bodies are validated against it.
 */

// ---------------------------------------------------------------------------------------------
// Enumerations (mirrored by the database check constraints in migration 0300)
// ---------------------------------------------------------------------------------------------

export const ResourceKind = z.enum(['pitch', 'subdivision', 'room', 'other']);
export type ResourceKind = z.infer<typeof ResourceKind>;
export const ResourceStatus = z.enum(['active', 'restricted', 'closed']);
export type ResourceStatus = z.infer<typeof ResourceStatus>;
export const EventKind = z.enum([
  'game',
  'practice',
  'session',
  'rental',
  'party',
  'pickup',
  'maintenance',
  'block',
]);
export type EventKind = z.infer<typeof EventKind>;
export const EventStatus = z.enum(['draft', 'published', 'canceled']);
export type EventStatus = z.infer<typeof EventStatus>;
export const DstResolution = z.enum(['exact', 'shifted_forward', 'first', 'second']);
export type DstResolution = z.infer<typeof DstResolution>;
export const NonexistentTimePolicy = z.enum(['shift_forward', 'skip']);
export type NonexistentTimePolicy = z.infer<typeof NonexistentTimePolicy>;
export const AmbiguousTimePolicy = z.enum(['first', 'second']);
export type AmbiguousTimePolicy = z.infer<typeof AmbiguousTimePolicy>;
export const ClosureSource = z.enum(['manual', 'maintenance', 'holiday']);
export type ClosureSource = z.infer<typeof ClosureSource>;
export const ClosureStatus = z.enum(['pending', 'active', 'lifted', 'withdrawn']);
export type ClosureStatus = z.infer<typeof ClosureStatus>;
export const ClosureResolutionMode = z.enum(['cancel_affected', 'leave_for_resolution']);
export type ClosureResolutionMode = z.infer<typeof ClosureResolutionMode>;
export const ScheduleDraftStatus = z.enum([
  'editing',
  'validated',
  'publishing',
  'published',
  'failed',
  'discarded',
]);
export type ScheduleDraftStatus = z.infer<typeof ScheduleDraftStatus>;
export const DraftChangeKind = z.enum(['create', 'move', 'cancel', 'resize', 'resource_change']);
export type DraftChangeKind = z.infer<typeof DraftChangeKind>;
export const PartyType = z.enum(['team', 'person', 'equipment']);
export type PartyType = z.infer<typeof PartyType>;
export const SeriesEditScope = z.enum(['one', 'this_and_future', 'entire_series']);
export type SeriesEditScope = z.infer<typeof SeriesEditScope>;

/** Facility-local wall-clock time 'HH:MM' (24:00 allowed as a closing time). */
export const LocalTime = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, 'local time must be HH:MM');
export type LocalTime = z.infer<typeof LocalTime>;
export const LocalDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'local date must be YYYY-MM-DD');
export type LocalDate = z.infer<typeof LocalDate>;
export const Weekday = z.number().int().min(0).max(6);

/**
 * A sport slug (migration 0304): lower-case letters, digits and underscores. Which sports exist is
 * the scheduling policy's vocabulary (`DEFAULT_SPORTS`, an engineering placeholder pending the
 * operator's list of offered sports); the API refuses a sport outside it with VALIDATION_FAILED
 * `details.code = unknown_sport`.
 */
export const SportSlug = z
  .string()
  .regex(/^[a-z][a-z0-9_]{0,39}$/, 'sport must be a lower-case slug (letters, digits, _)');
export type SportSlug = z.infer<typeof SportSlug>;

const Minutes = z
  .number()
  .int()
  .min(0)
  .max(24 * 60);

// ---------------------------------------------------------------------------------------------
// Inventory (SPK-SCHED-001/002)
// ---------------------------------------------------------------------------------------------

export const ResourceSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    kind: ResourceKind,
    name: z.string(),
    parentResourceId: z.uuid().nullable(),
    dimensions: z.record(z.string(), z.unknown()),
    compatibleFormats: z.array(z.string()),
    /** Sports the space supports (empty: every sport). An event naming another sport conflicts. */
    compatibleSports: z.array(SportSlug),
    defaultSetupMinutes: z.number().int(),
    defaultCleanupMinutes: z.number().int(),
    requiredEquipment: z.array(z.unknown()),
    staffingConstraints: z.record(z.string(), z.unknown()),
    status: ResourceStatus,
    conflictUnitIds: z.array(z.uuid()),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Resource');
export type Resource = z.infer<typeof ResourceSchema>;

export const CreateResourceBody = withCommandMeta({
  facilityId: z.uuid(),
  kind: ResourceKind,
  name: z.string().min(1).max(200),
  parentResourceId: z.uuid().optional(),
  dimensions: z.record(z.string(), z.unknown()).optional(),
  compatibleFormats: z.array(z.string().min(1).max(50)).max(50).optional(),
  compatibleSports: z.array(SportSlug).max(20).optional(),
  defaultSetupMinutes: Minutes.optional(),
  defaultCleanupMinutes: Minutes.optional(),
  requiredEquipment: z.array(z.unknown()).max(100).optional(),
  staffingConstraints: z.record(z.string(), z.unknown()).optional(),
  /** Conflict units this resource occupies. Omitted: a dedicated unit is created for the resource. */
  conflictUnitIds: z.array(z.uuid()).max(100).optional(),
}).openapi('CreateResourceBody');
export type CreateResourceBody = z.infer<typeof CreateResourceBody>;

export const UpdateResourceBody = withCommandMeta({
  name: z.string().min(1).max(200).optional(),
  dimensions: z.record(z.string(), z.unknown()).optional(),
  compatibleFormats: z.array(z.string().min(1).max(50)).max(50).optional(),
  compatibleSports: z.array(SportSlug).max(20).optional(),
  defaultSetupMinutes: Minutes.optional(),
  defaultCleanupMinutes: Minutes.optional(),
  requiredEquipment: z.array(z.unknown()).max(100).optional(),
  staffingConstraints: z.record(z.string(), z.unknown()).optional(),
  status: ResourceStatus.optional(),
  conflictUnitIds: z.array(z.uuid()).min(1).max(100).optional(),
})
  // §4.9: a sensitive stale edit fails rather than overwrite newer work
  .extend({ expectedRevision: Revision })
  .openapi('UpdateResourceBody');
export type UpdateResourceBody = z.infer<typeof UpdateResourceBody>;

export const ListResourcesQuery = z.object({ facilityId: z.uuid() });

export const ResourceConfigurationSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    name: z.string(),
    description: z.string().nullable(),
    active: z.boolean(),
    memberResourceIds: z.array(z.uuid()),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('ResourceConfiguration');
export type ResourceConfiguration = z.infer<typeof ResourceConfigurationSchema>;

export const CreateResourceConfigurationBody = withCommandMeta({
  facilityId: z.uuid(),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  active: z.boolean().optional(),
  /** Resources that may operate simultaneously under this arrangement. */
  memberResourceIds: z.array(z.uuid()).min(1).max(100),
}).openapi('CreateResourceConfigurationBody');
export type CreateResourceConfigurationBody = z.infer<typeof CreateResourceConfigurationBody>;

export const UpdateResourceConfigurationBody = withCommandMeta({
  name: z.string().min(1).max(200).optional(),
  description: z.string().max(2000).nullable().optional(),
  active: z.boolean().optional(),
  memberResourceIds: z.array(z.uuid()).min(1).max(100).optional(),
})
  // §4.9: a sensitive stale edit fails rather than overwrite newer work
  .extend({ expectedRevision: Revision })
  .openapi('UpdateResourceConfigurationBody');
export type UpdateResourceConfigurationBody = z.infer<typeof UpdateResourceConfigurationBody>;

export const ConflictUnitSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    name: z.string(),
    resourceIds: z.array(z.uuid()),
    createdAt: Instant,
  })
  .openapi('ConflictUnit');
export type ConflictUnit = z.infer<typeof ConflictUnitSchema>;

export const CreateConflictUnitBody = withCommandMeta({
  facilityId: z.uuid(),
  name: z.string().min(1).max(200),
}).openapi('CreateConflictUnitBody');
export type CreateConflictUnitBody = z.infer<typeof CreateConflictUnitBody>;

export const OperatingHoursSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    resourceId: z.uuid().nullable(),
    weekday: Weekday,
    opensAt: LocalTime,
    closesAt: LocalTime,
  })
  .openapi('OperatingHours');
export type OperatingHours = z.infer<typeof OperatingHoursSchema>;

export const CreateOperatingHoursBody = withCommandMeta({
  facilityId: z.uuid(),
  /** Omitted: the window applies to the whole facility (resources without their own hours inherit it). */
  resourceId: z.uuid().optional(),
  weekday: Weekday,
  opensAt: LocalTime,
  closesAt: LocalTime,
}).openapi('CreateOperatingHoursBody');
export type CreateOperatingHoursBody = z.infer<typeof CreateOperatingHoursBody>;

export const ListOperatingHoursQuery = z.object({
  facilityId: z.uuid(),
  resourceId: z.uuid().optional(),
});

// ---------------------------------------------------------------------------------------------
// Events, commitments, reservations (SPK-SCHED-003/004, §4.7 invariant 4)
// ---------------------------------------------------------------------------------------------

export const PartyCommitmentSchema = z
  .object({
    partyType: PartyType,
    partyId: z.uuid(),
    /** home_team, away_team, official, coach, participant, equipment … (free text, documented by the owning module) */
    role: z.string().min(1).max(50).default('participant'),
  })
  .openapi('PartyCommitment');
export type PartyCommitment = z.infer<typeof PartyCommitmentSchema>;

/** The practical details customers and staff see; carried old/new in schedule notices (SPK-COMMS-005). */
export const EventDetailsSchema = z
  .object({
    title: z.string(),
    kind: EventKind,
    scheduledStart: Instant,
    scheduledEnd: Instant,
    timezone: IanaTimezone,
    facilityId: z.uuid(),
    resources: z.array(z.object({ id: z.uuid(), name: z.string() })),
    status: EventStatus,
  })
  .openapi('EventDetails');
export type EventDetails = z.infer<typeof EventDetailsSchema>;

export const EventSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    kind: EventKind,
    title: z.string(),
    format: z.string().nullable(),
    /** The sport the event is played as (null: not stated); drives the sport colour on schedules. */
    sport: SportSlug.nullable(),
    seriesId: z.uuid().nullable(),
    occurrenceIndex: z.number().int().nullable(),
    scheduledStart: Instant,
    scheduledEnd: Instant,
    timezone: IanaTimezone,
    setupMinutes: z.number().int(),
    cleanupMinutes: z.number().int(),
    dstResolution: DstResolution,
    status: EventStatus,
    publishedRevision: z.number().int().nullable(),
    revision: Revision,
    sourceType: z.string().nullable(),
    sourceId: z.uuid().nullable(),
    resourceIds: z.array(z.uuid()),
    commitments: z.array(PartyCommitmentSchema),
    canceledAt: Instant.nullable(),
    cancelReason: z.string().nullable(),
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Event');
export type Event = z.infer<typeof EventSchema>;

export const ListEventsQuery = PageRequestSchema.extend({
  facilityId: z.uuid(),
  start: Instant,
  end: Instant,
  resourceId: z.uuid().optional(),
  status: EventStatus.optional(),
  sourceType: z.string().max(100).optional(),
  sourceId: z.uuid().optional(),
});
export type ListEventsQuery = z.infer<typeof ListEventsQuery>;

export const ReservationSchema = z
  .object({
    id: z.uuid(),
    eventId: z.uuid(),
    resourceId: z.uuid(),
    occupied: IntervalSchema,
    status: z.enum(['active', 'released']),
  })
  .openapi('Reservation');
export type Reservation = z.infer<typeof ReservationSchema>;

/**
 * R3-PERFORMANCE-04 (§4.5 bounded queries): the longest window `GET /v1/reservations` and
 * `GET /v1/resources/{id}/availability` cover, the bound the customer booking search already uses
 * (`BookingAvailabilityQuery`). A longer or reversed window is refused as VALIDATION_FAILED, so
 * one request walks and returns a bounded number of candidates (at most 31 days of 5-minute steps,
 * 8,928 slots) instead of blocking the process on a multi-year search.
 */
export const SCHEDULE_QUERY_MAX_SPAN_DAYS = 31;
export const SCHEDULE_QUERY_MAX_SPAN_MS = SCHEDULE_QUERY_MAX_SPAN_DAYS * 86_400_000;
const startBeforeEnd = (v: { start: string; end: string }) =>
  Date.parse(v.start) < Date.parse(v.end);
const withinQuerySpan = (v: { start: string; end: string }) =>
  Date.parse(v.end) - Date.parse(v.start) <= SCHEDULE_QUERY_MAX_SPAN_MS;

export const ListReservationsQuery = z
  .object({
    facilityId: z.uuid().optional(),
    resourceId: z.uuid().optional(),
    start: Instant,
    end: Instant,
  })
  .refine(startBeforeEnd, { message: 'start must be before end', path: ['end'] })
  .refine(withinQuerySpan, {
    message: `the window is at most ${SCHEDULE_QUERY_MAX_SPAN_DAYS} days`,
    path: ['end'],
  });

export const AvailabilityQuery = z
  .object({
    start: Instant,
    end: Instant,
    durationMinutes: z.coerce
      .number()
      .int()
      .min(5)
      .max(24 * 60),
    setupMinutes: z.coerce
      .number()
      .int()
      .min(0)
      .max(24 * 60)
      .optional(),
    cleanupMinutes: z.coerce
      .number()
      .int()
      .min(0)
      .max(24 * 60)
      .optional(),
    /** Candidate start times step (default 15). */
    stepMinutes: z.coerce.number().int().min(5).max(240).optional(),
  })
  .refine(startBeforeEnd, { message: 'start must be before end', path: ['end'] })
  .refine(withinQuerySpan, {
    message: `the window is at most ${SCHEDULE_QUERY_MAX_SPAN_DAYS} days`,
    path: ['end'],
  });
export type AvailabilityQuery = z.infer<typeof AvailabilityQuery>;

export const AvailabilityResponse = z
  .object({ resourceId: z.uuid(), slots: z.array(IntervalSchema) })
  .openapi('Availability');

/** A conflict detail names the colliding event ids (RESOURCE_CONFLICT details). */
export const ConflictDetailSchema = z
  .object({
    code: z.enum([
      'physical_overlap',
      'party_overlap',
      'insufficient_rest',
      'closure',
      'outside_operating_hours',
      'resource_unavailable',
      'incompatible_format',
      'incompatible_sport',
      'configuration_not_permitted',
      'intra_draft_overlap',
      // SPK-SCHED-011 (proposed amendment PA-18): a live slot hold covers the range.
      'slot_hold',
    ]),
    message: z.string(),
    resourceId: z.uuid().optional(),
    conflictUnitId: z.uuid().optional(),
    conflictingEventIds: z.array(z.uuid()).default([]),
    closureId: z.uuid().optional(),
    /** The live slot holds in the way (`slot_hold`). */
    slotHoldIds: z.array(z.uuid()).optional(),
    party: PartyCommitmentSchema.pick({ partyType: true, partyId: true }).optional(),
    changeSequences: z.array(z.number().int()).optional(),
    /**
     * Commitments of the party held by another module (for example `workforce.assignments`, an
     * accepted assignment, SPK-STAFF-003), named by source and record id.
     */
    externalCommitments: z.array(z.object({ source: z.string(), id: z.uuid() })).optional(),
  })
  .openapi('ConflictDetail');
export type ConflictDetail = z.infer<typeof ConflictDetailSchema>;

// ---------------------------------------------------------------------------------------------
// Series and recurrence (SPK-SCHED-007/008)
// ---------------------------------------------------------------------------------------------

export const RecurrenceRuleSchema = z
  .object({
    frequency: z.enum(['daily', 'weekly']),
    interval: z.number().int().min(1).max(52).default(1),
    /** Weekly only: weekdays (0 = Sunday). Defaults to the start date's weekday. */
    byWeekday: z.array(Weekday).min(1).max(7).optional(),
    startDate: LocalDate,
    until: LocalDate.optional(),
    count: z.number().int().min(1).max(366).optional(),
  })
  .refine((r) => r.until !== undefined || r.count !== undefined, {
    message: 'a recurrence needs an until date or a count',
  })
  .openapi('RecurrenceRule');
export type RecurrenceRule = z.infer<typeof RecurrenceRuleSchema>;

export const EventSeriesSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    kind: EventKind,
    title: z.string(),
    sport: SportSlug.nullable(),
    timezone: IanaTimezone,
    recurrence: RecurrenceRuleSchema,
    localStartTime: LocalTime,
    durationMinutes: z.number().int(),
    setupMinutes: z.number().int(),
    cleanupMinutes: z.number().int(),
    nonexistentPolicy: NonexistentTimePolicy,
    ambiguousPolicy: AmbiguousTimePolicy,
    exceptions: z.array(LocalDate),
    resourceIds: z.array(z.uuid()),
    commitments: z.array(PartyCommitmentSchema),
    sourceType: z.string().nullable(),
    sourceId: z.uuid().nullable(),
    status: z.enum(['active', 'ended']),
    revision: Revision,
    eventIds: z.array(z.uuid()),
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('EventSeries');
export type EventSeries = z.infer<typeof EventSeriesSchema>;

export const CreateEventSeriesBody = withCommandMeta({
  facilityId: z.uuid(),
  kind: EventKind,
  title: z.string().min(1).max(200),
  /** Every occurrence is played as this sport (checked against the vocabulary and the resources). */
  sport: SportSlug.optional(),
  recurrence: RecurrenceRuleSchema,
  localStartTime: LocalTime,
  durationMinutes: z
    .number()
    .int()
    .min(5)
    .max(24 * 60),
  setupMinutes: Minutes.optional(),
  cleanupMinutes: Minutes.optional(),
  /**
   * SPK-SCHED-008: required when the local start time does not exist on some date of the rule
   * (spring-forward gap); without it the series is refused with details.code
   * dst_resolution_required naming those dates.
   */
  nonexistentPolicy: NonexistentTimePolicy.optional(),
  /** SPK-SCHED-008: required when the local start time occurs twice on some date (fall-back overlap). */
  ambiguousPolicy: AmbiguousTimePolicy.optional(),
  exceptions: z.array(LocalDate).max(366).optional(),
  resourceIds: z.array(z.uuid()).min(1).max(20),
  commitments: z.array(PartyCommitmentSchema).max(100).optional(),
  sourceType: z.string().min(1).max(100).optional(),
  sourceId: z.uuid().optional(),
}).openapi('CreateEventSeriesBody');
export type CreateEventSeriesBody = z.infer<typeof CreateEventSeriesBody>;

export const SeriesEditChanges = z
  .object({
    title: z.string().min(1).max(200).optional(),
    localStartTime: LocalTime.optional(),
    durationMinutes: z
      .number()
      .int()
      .min(5)
      .max(24 * 60)
      .optional(),
    setupMinutes: Minutes.optional(),
    cleanupMinutes: Minutes.optional(),
    resourceIds: z.array(z.uuid()).min(1).max(20).optional(),
    /**
     * SPK-SCHED-008 (R3-TRACE-A-08): required when the new `localStartTime` does not exist on some
     * in-scope date (spring-forward gap), as on creation; without it the edit, its preview
     * included, is refused with details.code dst_resolution_required naming those dates. The
     * series' own local start time reuses the policy chosen for it. `skip` cancels the occurrence
     * on such a date; it never keeps its old start. Sent without a new local start time, it
     * applies only to occurrences shifted out of a gap (`dstResolution` shifted_forward: `skip`
     * cancels them). An `entire_series` edit stores the chosen policy on the series.
     */
    nonexistentPolicy: NonexistentTimePolicy.optional(),
    /**
     * SPK-SCHED-008: required when the new `localStartTime` occurs twice on some in-scope date
     * (fall-back overlap). Sent without a new local start time, it applies only to occurrences
     * resolved in an overlap (`dstResolution` first or second); every other occurrence keeps its
     * instant and recorded resolution.
     */
    ambiguousPolicy: AmbiguousTimePolicy.optional(),
    /** Cancel the selected occurrences instead of changing them. */
    cancel: z.boolean().optional(),
  })
  .openapi('SeriesEditChanges');

export const EditEventSeriesBody = withCommandMeta({
  scope: SeriesEditScope,
  /** Required for scope 'one' and 'this_and_future'. */
  occurrenceIndex: z.number().int().min(0).optional(),
  /** When true, return exactly which events would change without committing anything. */
  preview: z.boolean().default(false),
  changes: SeriesEditChanges,
})
  // §4.9: a sensitive stale edit fails rather than overwrite newer work (previews too: the series
  // view returns its revision)
  .extend({ expectedRevision: Revision })
  .refine((b) => b.scope === 'entire_series' || b.occurrenceIndex !== undefined, {
    message: 'occurrenceIndex is required for this scope',
    path: ['occurrenceIndex'],
  })
  .openapi('EditEventSeriesBody');
export type EditEventSeriesBody = z.infer<typeof EditEventSeriesBody>;

export const SeriesEditPreviewSchema = z
  .object({
    seriesId: z.uuid(),
    scope: SeriesEditScope,
    committed: z.boolean(),
    /** Exactly which events change, with before/after practical details (after is null for a cancel). */
    affected: z.array(
      z.object({
        eventId: z.uuid(),
        occurrenceIndex: z.number().int(),
        before: EventDetailsSchema,
        after: EventDetailsSchema.nullable(),
        dstResolution: DstResolution,
      }),
    ),
    /** Events outside the scope (including past, played or attended occurrences) keep their identity and details. */
    unchangedEventIds: z.array(z.uuid()),
  })
  .openapi('SeriesEditPreview');
export type SeriesEditPreview = z.infer<typeof SeriesEditPreviewSchema>;

// ---------------------------------------------------------------------------------------------
// Closures (SPK-SCHED-009)
// ---------------------------------------------------------------------------------------------

export const ClosureImpactSchema = z
  .object({
    interval: IntervalSchema,
    affectedEvents: z.array(
      z.object({
        eventId: z.uuid(),
        title: z.string(),
        kind: EventKind,
        status: EventStatus,
        scheduledStart: Instant,
        scheduledEnd: Instant,
        sourceType: z.string().nullable(),
        sourceId: z.uuid().nullable(),
        resourceIds: z.array(z.uuid()),
        reservationIds: z.array(z.uuid()),
        commitments: z.array(PartyCommitmentSchema),
      }),
    ),
    /** Owning records (fixtures, sessions, rentals …) whose events are affected, for downstream resolution. */
    sourceRecords: z.array(
      z.object({ sourceType: z.string(), sourceId: z.uuid(), eventIds: z.array(z.uuid()) }),
    ),
    /**
     * SPK-SCHED-009 customers: participants of the affected events, from the modules that own the
     * participation (enrollment: enrolled or booked participants of a linked catalog session;
     * competition: rostered players of a committed team; scheduling: committed persons). Ids only.
     */
    customers: z.array(
      z.object({
        personId: z.uuid(),
        eventIds: z.array(z.uuid()),
        via: z.array(z.enum(['commitment', 'enrollment', 'booking', 'roster'])),
      }),
    ),
    /**
     * SPK-SCHED-009 financial obligations the affected participation was paid or is payable
     * through (identified only; any adjustment is a policy-governed staff resolution, DEC-003).
     */
    obligations: z.array(
      z.object({ type: z.string(), id: z.string(), eventIds: z.array(z.uuid()) }),
    ),
    /** SPK-SCHED-009 messages: notices about an affected event not yet sent, which the change may supersede. */
    messages: z.array(
      z.object({
        notificationId: z.uuid(),
        eventId: z.uuid(),
        kind: z.string(),
        status: z.string(),
      }),
    ),
    /**
     * SPK-SCHED-009 staff (R3-TRACE-A-06): live staff assignments (officials, coaches, supervisors,
     * organizers; proposed, offered or accepted) on the affected events, from the module that owns
     * them, so the scheduler resolving the closure knows whom to stand down or reassign. Ids, kind,
     * role and status only. `null` means staff was NOT IDENTIFIED: no module that owns staff
     * assignments answered for these events (none is registered yet, or the impact was recorded
     * before staff was identified). It never means "no staff"; that is `[]`, also returned when
     * the closure affects no event. Every response carries it; a reader treats an absent value as
     * `null` (the default).
     */
    staff: z
      .array(
        z.object({
          assignmentId: z.uuid(),
          personId: z.uuid(),
          eventId: z.uuid(),
          kind: z.string(),
          role: z.string(),
          status: z.string(),
        }),
      )
      .nullable()
      .default(null),
    summary: z.object({
      games: z.number().int(),
      programs: z.number().int(),
      rentals: z.number().int(),
      other: z.number().int(),
      teams: z.number().int(),
      people: z.number().int(),
      equipment: z.number().int(),
      customers: z.number().int(),
      obligations: z.number().int(),
      messages: z.number().int(),
      /**
       * Distinct staff members with a live assignment on an affected event (`staff`); `null`
       * (not identified) exactly when `staff` is null, never a count of 0 that nobody checked.
       */
      staff: z.number().int().nullable().default(null),
    }),
  })
  .openapi('ClosureImpact');
export type ClosureImpact = z.infer<typeof ClosureImpactSchema>;

export const ClosureSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    resourceId: z.uuid().nullable(),
    interval: IntervalSchema,
    reason: z.string(),
    source: ClosureSource,
    status: ClosureStatus,
    impact: ClosureImpactSchema.nullable(),
    resolution: z
      .object({
        mode: ClosureResolutionMode,
        canceledEventIds: z.array(z.uuid()),
        unresolvedEventIds: z.array(z.uuid()),
      })
      .nullable(),
    appliedAt: Instant.nullable(),
    liftedAt: Instant.nullable(),
    /** SCH-01 (SPK-FAC-003): set when a pending closure was withdrawn; it never applied. */
    withdrawnAt: Instant.nullable(),
    withdrawalReason: z.string().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('Closure');
export type Closure = z.infer<typeof ClosureSchema>;

/** `reason` is the closure's own reason (required) and is reused as the command reason. */
export const CreateClosureBody = z
  .object({
    ...CommandMetaSchema.shape,
    facilityId: z.uuid(),
    resourceId: z.uuid().optional(),
    interval: IntervalSchema,
    reason: z.string().min(1).max(2000),
    source: ClosureSource.default('manual'),
  })
  .openapi('CreateClosureBody');
export type CreateClosureBody = z.infer<typeof CreateClosureBody>;

export const ApplyClosureBody = withCommandMeta({
  mode: ClosureResolutionMode,
}).openapi('ApplyClosureBody');
export type ApplyClosureBody = z.infer<typeof ApplyClosureBody>;

export const LiftClosureBody = withCommandMeta({}).openapi('LiftClosureBody');
export type LiftClosureBody = z.infer<typeof LiftClosureBody>;

export const ListClosuresQuery = z.object({
  facilityId: z.uuid(),
  status: ClosureStatus.optional(),
});

/**
 * SCH-01 (SPK-FAC-003, ClosureMachine `withdraw`): withdraw a pending closure before it applies.
 * The reason is required and stored on the closure and its audit record.
 */
export const WithdrawClosureBody = z
  .object({
    ...CommandMetaSchema.shape,
    reason: z.string().min(1).max(2000),
  })
  .openapi('WithdrawClosureBody');
export type WithdrawClosureBody = z.infer<typeof WithdrawClosureBody>;

/**
 * SCH-01 (SPK-SCHED-009): the impact a closure of this area and interval would have, computed
 * without creating a closure. `resourceId` absent means the whole facility.
 */
export const ClosureImpactQuery = z.object({
  facilityId: z.uuid(),
  resourceId: z.uuid().optional(),
  start: Instant,
  end: Instant,
});
export type ClosureImpactQuery = z.infer<typeof ClosureImpactQuery>;

// ---------------------------------------------------------------------------------------------
// Drafts and publication (SPK-SCHED-005/006)
// ---------------------------------------------------------------------------------------------

export const ProposedEventFieldsSchema = z
  .object({
    kind: EventKind.optional(),
    title: z.string().min(1).max(200).optional(),
    format: z.string().min(1).max(50).nullable().optional(),
    /** The sport (null clears it); checked against the vocabulary and the resources. */
    sport: SportSlug.nullable().optional(),
    scheduledStart: Instant.optional(),
    scheduledEnd: Instant.optional(),
    setupMinutes: Minutes.optional(),
    cleanupMinutes: Minutes.optional(),
    sourceType: z.string().min(1).max(100).optional(),
    sourceId: z.uuid().optional(),
    commitments: z.array(PartyCommitmentSchema).max(100).optional(),
    reason: z.string().max(2000).optional(),
  })
  .openapi('ProposedEventFields');
export type ProposedEventFields = z.infer<typeof ProposedEventFieldsSchema>;

export const DraftChangeInputSchema = z
  .object({
    kind: DraftChangeKind,
    /** Required for every kind except create; for create it may name an existing draft event to publish. */
    targetEventId: z.uuid().optional(),
    proposed: ProposedEventFieldsSchema.optional(),
    resourceIds: z.array(z.uuid()).max(20).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.kind !== 'create' && !c.targetEventId) {
      ctx.addIssue({ code: 'custom', path: ['targetEventId'], message: 'targetEventId required' });
    }
    const p = c.proposed ?? {};
    if (c.kind === 'create' && !c.targetEventId) {
      for (const key of ['kind', 'title', 'scheduledStart', 'scheduledEnd'] as const) {
        if (p[key] === undefined) {
          ctx.addIssue({ code: 'custom', path: ['proposed', key], message: `${key} required` });
        }
      }
      if (!c.resourceIds?.length) {
        ctx.addIssue({ code: 'custom', path: ['resourceIds'], message: 'resourceIds required' });
      }
    }
    if (c.kind === 'move' && (!p.scheduledStart || !p.scheduledEnd)) {
      ctx.addIssue({ code: 'custom', path: ['proposed'], message: 'move needs start and end' });
    }
    if (c.kind === 'resize' && !p.scheduledEnd && !p.scheduledStart) {
      ctx.addIssue({ code: 'custom', path: ['proposed'], message: 'resize needs a new boundary' });
    }
    if (c.kind === 'resource_change' && !c.resourceIds?.length) {
      ctx.addIssue({ code: 'custom', path: ['resourceIds'], message: 'resourceIds required' });
    }
    if (p.scheduledStart && p.scheduledEnd && p.scheduledStart >= p.scheduledEnd) {
      ctx.addIssue({ code: 'custom', path: ['proposed'], message: 'start must be before end' });
    }
  })
  .openapi('DraftChangeInput');
export type DraftChangeInput = z.infer<typeof DraftChangeInputSchema>;

export const DraftChangeSchema = z
  .object({
    sequence: z.number().int(),
    kind: DraftChangeKind,
    targetEventId: z.uuid().nullable(),
    baseEventRevision: z.number().int().nullable(),
    proposed: ProposedEventFieldsSchema,
    resourceIds: z.array(z.uuid()),
  })
  .openapi('DraftChange');
export type DraftChange = z.infer<typeof DraftChangeSchema>;

export const ValidationIssueSchema = z
  .object({
    severity: z.enum(['error', 'warning']),
    code: z.string(),
    message: z.string(),
    changeSequence: z.number().int().optional(),
    eventId: z.uuid().optional(),
    detail: ConflictDetailSchema.optional(),
  })
  .openapi('ValidationIssue');
export type ValidationIssue = z.infer<typeof ValidationIssueSchema>;

export const ValidationResultSchema = z
  .object({
    ok: z.boolean(),
    validatedAt: Instant,
    issues: z.array(ValidationIssueSchema),
  })
  .openapi('ValidationResult');
export type ValidationResult = z.infer<typeof ValidationResultSchema>;

export const ScheduleDraftSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    name: z.string(),
    status: ScheduleDraftStatus,
    author: z.object({
      kind: z.string(),
      accountId: z.uuid().nullable(),
      actorLabel: z.string(),
    }),
    baseRevision: z.object({
      capturedAt: Instant,
      eventRevisions: z.record(z.uuid(), z.number().int()),
    }),
    changes: z.array(DraftChangeSchema),
    validationResults: ValidationResultSchema.nullable(),
    lastSavedAt: Instant,
    validatedAt: Instant.nullable(),
    publishedAt: Instant.nullable(),
    publicationGroupId: z.uuid().nullable(),
    revision: Revision,
    createdAt: Instant,
    updatedAt: Instant,
  })
  .openapi('ScheduleDraft');
export type ScheduleDraft = z.infer<typeof ScheduleDraftSchema>;

/**
 * SPK-SCHED-004: the limits the conflict check applies at a facility, for a screen that plans
 * times before anything is checked.
 */
export const ScheduleLimitsSchema = z
  .object({
    facilityId: z.uuid(),
    /** The least minutes between two games of one team; less is refused at publication. */
    teamRestMinutes: z.number().int().nonnegative(),
  })
  .openapi('ScheduleLimits');
export type ScheduleLimits = z.infer<typeof ScheduleLimitsSchema>;

export const CreateScheduleDraftBody = withCommandMeta({
  facilityId: z.uuid(),
  name: z.string().min(1).max(200),
  changes: z.array(DraftChangeInputSchema).max(500).optional(),
}).openapi('CreateScheduleDraftBody');
export type CreateScheduleDraftBody = z.infer<typeof CreateScheduleDraftBody>;

/** Autosave replaces the whole change list; expectedRevision is required so concurrent editors never overwrite each other. */
export const AutosaveScheduleDraftBody = withCommandMeta({
  name: z.string().min(1).max(200).optional(),
  changes: z.array(DraftChangeInputSchema).max(500),
})
  // §4.9: a sensitive stale edit fails rather than overwrite newer work
  .extend({ expectedRevision: Revision })
  .openapi('AutosaveScheduleDraftBody');
export type AutosaveScheduleDraftBody = z.infer<typeof AutosaveScheduleDraftBody>;

export const ValidateScheduleDraftBody = withCommandMeta({}).openapi('ValidateScheduleDraftBody');
export const PublishScheduleDraftBody = withCommandMeta({}).openapi('PublishScheduleDraftBody');
export const DiscardScheduleDraftBody = withCommandMeta({}).openapi('DiscardScheduleDraftBody');

export const PublicationSchema = z
  .object({
    id: z.uuid(),
    draftId: z.uuid(),
    facilityId: z.uuid(),
    operationId: z.uuid().nullable(),
    committedAt: Instant,
    eventIds: z.array(z.uuid()),
    noticeEventIds: z.array(z.uuid()),
    summary: z.object({
      changes: z.array(
        z.object({
          sequence: z.number().int(),
          kind: DraftChangeKind,
          eventId: z.uuid(),
        }),
      ),
      remainingObligations: z.array(
        z.object({
          code: z.string(),
          message: z.string(),
          owner: z.string(),
          deadline: Instant.nullable(),
        }),
      ),
    }),
  })
  .openapi('Publication');
export type Publication = z.infer<typeof PublicationSchema>;

/**
 * Direct timeline commands (SPK-SCHED-005/006, SPK-COMMS-005). A move or a cancel of one published
 * event is written as a single-change schedule draft and published in the same transaction, so it
 * keeps every publication guarantee: authorization to draft and to publish, the event's
 * `expectedRevision`, the full conflict detection, fixture obligations, one change notice with the
 * old and new practical details, a publication record and a `scheduling.publish_schedule`
 * operation. A refusal publishes nothing and leaves no draft behind.
 */
export const DirectMoveEventBody = withCommandMeta({
  scheduledStart: Instant,
  scheduledEnd: Instant,
  /** Omitted: the event keeps its spaces. */
  resourceIds: z.array(z.uuid()).min(1).max(20).optional(),
})
  .extend({ expectedRevision: Revision })
  .refine((b) => Date.parse(b.scheduledStart) < Date.parse(b.scheduledEnd), {
    message: 'scheduledStart must be before scheduledEnd',
    path: ['scheduledEnd'],
  })
  .openapi('DirectMoveEventBody');
export type DirectMoveEventBody = z.infer<typeof DirectMoveEventBody>;

/** `reason` is the cancellation reason customers are told (required, SPK-COMMS-005). */
export const DirectCancelEventBody = z
  .object({
    ...CommandMetaSchema.shape,
    expectedRevision: Revision,
    reason: z.string().trim().min(1).max(2000),
  })
  .openapi('DirectCancelEventBody');
export type DirectCancelEventBody = z.infer<typeof DirectCancelEventBody>;

export const DirectEventChangeSchema = z
  .object({
    /** The event after the change. */
    event: EventSchema,
    /** The single-change publication group (its draft is kept as the record of the change). */
    publication: PublicationSchema,
  })
  .openapi('DirectEventChange');
export type DirectEventChange = z.infer<typeof DirectEventChangeSchema>;

export const ListScheduleDraftsQuery = z.object({
  facilityId: z.uuid(),
  status: ScheduleDraftStatus.optional(),
});

// ---------------------------------------------------------------------------------------------
// Composed reads for staff screens (schedule detail rail, page headers, availability finders)
// ---------------------------------------------------------------------------------------------

/**
 * `GET /v1/events/{id}/detail` (SPK-SCHED-003, SPK-SCHED-009, SPK-READY-001): one event with what
 * the modules that own the participation answer for it, read-only. Teams are the event's team
 * commitments (named by competition); staff are the live assignments workforce holds on the event
 * (named by identity: names only, §4.14); attendees are counts of distinct participants from the
 * modules that own them (enrollment, bookings, rosters, committed persons), never names. A section
 * no module answered says so (`identified: false`, a null name); it never reads as none.
 */
export const EventDetailSchema = z
  .object({
    event: EventSchema,
    teams: z.array(
      z.object({
        teamEntryId: z.uuid(),
        /** home_team, away_team … as committed. */
        role: z.string(),
        /** null: competition did not name the entry (not visible or not answered). */
        teamName: z.string().nullable(),
        /** Players on the entry's effective roster at the event's start; null when not answered. */
        rosterSize: z.number().int().nullable(),
      }),
    ),
    staff: z.object({
      /** false: no module that owns staff assignments answered (never "no staff"). */
      identified: z.boolean(),
      assignments: z.array(
        z.object({
          assignmentId: z.uuid(),
          personId: z.uuid(),
          /** null: the name is not available. */
          displayName: z.string().nullable(),
          kind: z.string(),
          role: z.string(),
          status: z.string(),
        }),
      ),
    }),
    /** Committed persons by role (officials, coaches, participants), counts only. */
    committedPeople: z.array(z.object({ role: z.string(), count: z.number().int() })),
    attendees: z.object({
      /** Distinct participants of the event across every source. */
      total: z.number().int(),
      byVia: z.object({
        commitment: z.number().int(),
        enrollment: z.number().int(),
        booking: z.number().int(),
        roster: z.number().int(),
      }),
    }),
    /**
     * The fixture the event belongs to (sourceType `fixture`), or null. Its readiness is
     * competition's evaluation, read at `GET /v1/fixtures/{fixtureId}/readiness` under the
     * fixture's own authorization (competition depends on scheduling, so scheduling does not
     * evaluate it).
     */
    fixtureId: z.uuid().nullable(),
    /**
     * The audience the communications module resolves for "message attendees"
     * (`POST /v1/notifications` with `subject: { type: 'event', id }`): the committed team entries
     * and the participants as subject persons. Ids only; recipients are resolved from current
     * permissions by communications (SPK-COMMS-003), channel policy pending DEC-012/DEC-062.
     */
    messageAudience: z.object({
      teamEntryIds: z.array(z.uuid()),
      subjectPersonIds: z.array(z.uuid()),
    }),
  })
  .openapi('EventDetail');
export type EventDetail = z.infer<typeof EventDetailSchema>;

/** Counts of a facility's activities and closures in a window (page headers, no names). */
export const ScheduleWindowSummarySchema = z
  .object({
    facilityId: z.uuid(),
    window: IntervalSchema,
    activities: z.object({
      /** Published and draft events overlapping the window (canceled ones are counted apart). */
      total: z.number().int(),
      published: z.number().int(),
      draft: z.number().int(),
      canceled: z.number().int(),
      byKind: z.record(z.string(), z.number().int()),
      /** Not-canceled events by sport; events that state none are under `unspecified`. */
      bySport: z.record(z.string(), z.number().int()),
    }),
    closures: z.object({
      active: z.number().int(),
      pending: z.number().int(),
    }),
  })
  .openapi('ScheduleWindowSummary');
export type ScheduleWindowSummary = z.infer<typeof ScheduleWindowSummarySchema>;

/** At most this many days per cross-resource availability read (a week grid plus a margin). */
export const FACILITY_AVAILABILITY_MAX_SPAN_DAYS = 14;
/** At most this many resources are searched by one cross-resource availability read. */
export const FACILITY_AVAILABILITY_MAX_RESOURCES = 40;

export const FacilityAvailabilityQuery = z
  .object({
    facilityId: z.uuid(),
    /** Only resources of this kind (the resource type of a booking finder). */
    resourceKind: ResourceKind.optional(),
    /** Only resources supporting this sport (an empty compatible list supports every sport). */
    sport: SportSlug.optional(),
    start: Instant,
    end: Instant,
    durationMinutes: z.coerce
      .number()
      .int()
      .min(5)
      .max(24 * 60),
    /** Candidate start times step (default 60 here: a grid, not a minute picker). */
    stepMinutes: z.coerce.number().int().min(5).max(240).optional(),
  })
  .refine(startBeforeEnd, { message: 'start must be before end', path: ['end'] })
  .refine(
    (v) =>
      Date.parse(v.end) - Date.parse(v.start) <= FACILITY_AVAILABILITY_MAX_SPAN_DAYS * 86_400_000,
    {
      message: `the window is at most ${FACILITY_AVAILABILITY_MAX_SPAN_DAYS} days`,
      path: ['end'],
    },
  );
export type FacilityAvailabilityQuery = z.infer<typeof FacilityAvailabilityQuery>;

/**
 * `GET /v1/resource-availability` (SPK-SCHED-002/003, SPK-COND-003): free start times per active resource
 * of a facility, with the same rules as one resource's availability (conflict units, buffers,
 * closures, operating hours). Free here is not a hold: the booking command checks again.
 */
export const FacilityAvailabilitySchema = z
  .object({
    facilityId: z.uuid(),
    window: IntervalSchema,
    durationMinutes: z.number().int(),
    stepMinutes: z.number().int(),
    resources: z.array(
      z.object({
        resourceId: z.uuid(),
        name: z.string(),
        kind: ResourceKind,
        parentResourceId: z.uuid().nullable(),
        slots: z.array(IntervalSchema),
      }),
    ),
  })
  .openapi('FacilityAvailability');
export type FacilityAvailability = z.infer<typeof FacilityAvailabilitySchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------

const IdParams = z.object({ id: z.uuid() });
const TAG = 'Scheduling';
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const idempotencyHeader = z.object({
  'Idempotency-Key': z.string().min(8).max(128),
});

function command(
  method: 'post' | 'patch' | 'delete',
  path: string,
  summary: string,
  body: z.ZodType | null,
  response: z.ZodType,
  status = 201,
  /** Operation-specific error responses beyond the common ones (R2-API-CONTRACT-04). */
  extra: Record<number, ReturnType<typeof err>> = {},
) {
  openApiRegistry.registerPath({
    method,
    path,
    summary,
    tags: [TAG],
    request: {
      params: path.includes('{id}') ? IdParams : undefined,
      headers: idempotencyHeader,
      body: body ? { content: { 'application/json': { schema: body } } } : undefined,
    },
    responses: {
      [status]: ok('Command outcome', response),
      400: err('Validation failed'),
      403: err('Access denied'),
      404: err('Not found or not visible'),
      409: err('Conflict (RESOURCE_CONFLICT, STALE_REVISION, INVALID_TRANSITION, IDEMPOTENCY_*)'),
      ...extra,
    },
  });
}

function query(
  path: string,
  summary: string,
  request: z.ZodObject<z.ZodRawShape> | null,
  response: z.ZodType,
) {
  openApiRegistry.registerPath({
    method: 'get',
    path,
    summary,
    tags: [TAG],
    request: {
      params: path.includes('{id}') ? IdParams : undefined,
      query: request ?? undefined,
    },
    responses: {
      200: ok('Result', response),
      403: err('Access denied'),
      404: err('Not found or not visible'),
    },
  });
}

command(
  'post',
  '/resources',
  'Create a resource (SPK-SCHED-001)',
  CreateResourceBody,
  ResourceSchema,
);
query('/resources', 'List facility resources', ListResourcesQuery, z.array(ResourceSchema));
query('/resources/{id}', 'Read a resource', null, ResourceSchema);
command('patch', '/resources/{id}', 'Update a resource', UpdateResourceBody, ResourceSchema, 200);
query(
  '/resources/{id}/availability',
  'Find available slots for a resource (SPK-SCHED-003)',
  AvailabilityQuery,
  AvailabilityResponse,
);
command(
  'post',
  '/resource-configurations',
  'Create a physical arrangement (SPK-SCHED-002)',
  CreateResourceConfigurationBody,
  ResourceConfigurationSchema,
);
query(
  '/resource-configurations',
  'List facility configurations',
  ListResourcesQuery,
  z.array(ResourceConfigurationSchema),
);
command(
  'patch',
  '/resource-configurations/{id}',
  'Update a configuration',
  UpdateResourceConfigurationBody,
  ResourceConfigurationSchema,
  200,
);
command(
  'post',
  '/conflict-units',
  'Create a conflict unit (SPK-SCHED-002)',
  CreateConflictUnitBody,
  ConflictUnitSchema,
);
query(
  '/conflict-units',
  'List facility conflict units',
  ListResourcesQuery,
  z.array(ConflictUnitSchema),
);
command(
  'post',
  '/operating-hours',
  'Add an operating window (SPK-SCHED-001)',
  CreateOperatingHoursBody,
  OperatingHoursSchema,
);
query(
  '/operating-hours',
  'List operating windows',
  ListOperatingHoursQuery,
  z.array(OperatingHoursSchema),
);
command(
  'delete',
  '/operating-hours/{id}',
  'Remove an operating window',
  null,
  z.object({ id: z.uuid() }),
  200,
);

command(
  'post',
  '/closures',
  'Create a closure with its impact preview (SPK-SCHED-009)',
  CreateClosureBody,
  ClosureSchema,
);
query('/closures', 'List closures', ListClosuresQuery, z.array(ClosureSchema));
query('/closures/{id}', 'Read a closure and its impact', null, ClosureSchema);
command(
  'post',
  '/closures/{id}/apply',
  'Apply a closure (SPK-SCHED-009, SPK-FAC-003)',
  ApplyClosureBody,
  ClosureSchema,
  200,
);
command(
  'post',
  '/closures/{id}/lift',
  'Lift a closure: authorized return to service (SPK-FAC-004)',
  LiftClosureBody,
  ClosureSchema,
  200,
  {
    422: err(
      'A restriction still holds the area (ELIGIBILITY_FAILED, details.code restriction_release_required): release the restriction in facilities instead',
    ),
  },
);
command(
  'post',
  '/closures/{id}/withdraw',
  'Withdraw a pending closure before it applies (SPK-FAC-003); a restriction-owned closure is withdrawn through its restriction',
  WithdrawClosureBody,
  ClosureSchema,
  200,
);
query(
  '/closure-impact',
  'Preview the impact of a closure of an area and interval without creating one (SPK-SCHED-009)',
  ClosureImpactQuery,
  ClosureImpactSchema,
);

query('/events', 'List events in a facility window', ListEventsQuery, pageSchema(EventSchema));
query('/events/{id}', 'Read an event', null, EventSchema);
query(
  '/events/{id}/detail',
  'Read an event with its teams, staff, attendee counts and message audience (staff)',
  null,
  EventDetailSchema,
);
command(
  'post',
  '/events/{id}/move',
  'Move a published event directly: a single-change draft published at once (SPK-SCHED-005/006)',
  DirectMoveEventBody,
  DirectEventChangeSchema,
  200,
);
command(
  'post',
  '/events/{id}/cancel',
  'Cancel a published event directly: a single-change draft published at once (SPK-SCHED-005/006)',
  DirectCancelEventBody,
  DirectEventChangeSchema,
  200,
);
openApiRegistry.registerPath({
  method: 'get',
  path: '/resource-availability',
  summary:
    'Free start times per resource of a facility (cross-resource availability, SPK-SCHED-003)',
  tags: [TAG],
  request: { query: FacilityAvailabilityQuery },
  responses: {
    200: ok('Result', FacilityAvailabilitySchema),
    400: err('Validation failed'),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
query(
  '/reservations',
  'List reservations by resource or facility and interval',
  ListReservationsQuery,
  z.array(ReservationSchema),
);

command(
  'post',
  '/event-series',
  'Create a recurring series and materialize its occurrences (SPK-SCHED-007/008)',
  CreateEventSeriesBody,
  EventSeriesSchema,
);
query('/event-series/{id}', 'Read a series', null, EventSeriesSchema);
command(
  'post',
  '/event-series/{id}/edits',
  'Edit one occurrence, this and future, or the entire series (SPK-SCHED-007)',
  EditEventSeriesBody,
  SeriesEditPreviewSchema,
  200,
);

command(
  'post',
  '/schedule-drafts',
  'Open a schedule draft (SPK-SCHED-005)',
  CreateScheduleDraftBody,
  ScheduleDraftSchema,
);
query(
  '/facilities/{id}/schedule-limits',
  'The limits the conflict check applies at a facility (SPK-SCHED-004)',
  null,
  ScheduleLimitsSchema,
);
query('/schedule-drafts', 'List drafts', ListScheduleDraftsQuery, z.array(ScheduleDraftSchema));
query('/schedule-drafts/{id}', 'Read a draft', null, ScheduleDraftSchema);
command(
  'patch',
  '/schedule-drafts/{id}',
  'Autosave draft changes',
  AutosaveScheduleDraftBody,
  ScheduleDraftSchema,
  200,
);
command(
  'post',
  '/schedule-drafts/{id}/validate',
  'Validate a draft against current records (SPK-SCHED-004)',
  ValidateScheduleDraftBody,
  ScheduleDraftSchema,
  200,
);
command(
  'post',
  '/schedule-drafts/{id}/publish',
  'Validate and commit a schedule revision (SPK-SCHED-006)',
  PublishScheduleDraftBody,
  PublicationSchema,
  200,
);
command(
  'post',
  '/schedule-drafts/{id}/discard',
  'Discard a draft',
  DiscardScheduleDraftBody,
  ScheduleDraftSchema,
  200,
);
