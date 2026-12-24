import type { ColumnType, Generated } from 'kysely';
import type { GeneratedTimestamp, Json, MinorUnits, NullableTimestamp, Timestamp } from './core';

/**
 * Workforce module tables (migration 0700, specification §3.10 SPK-STAFF-001..006, §4.4
 * Workforce, §4.6 Assignment machine). Generated range columns (`during`, `committed`) are
 * computed by PostgreSQL from the instants next to them and are never written by the application.
 */

/** A stored generated column: readable (as range text), never inserted or updated. */
export type GeneratedRange = ColumnType<string, never, never>;

export type AvailabilityKind = 'available' | 'unavailable';
export type AvailabilityStatus = 'active' | 'withdrawn';
export interface AvailabilityTable {
  id: string;
  organization_id: string;
  person_id: string;
  starts_at: Timestamp;
  ends_at: Timestamp;
  during: GeneratedRange;
  kind: AvailabilityKind;
  note: string | null;
  status: Generated<AvailabilityStatus>;
  withdrawn_at: NullableTimestamp;
  withdrawn_reason: string | null;
  recorded_by: Json<Record<string, unknown>>;
  recorded_by_person_id: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type QualificationStatus = 'pending_verification' | 'verified' | 'rejected' | 'revoked';
export interface QualificationsTable {
  id: string;
  organization_id: string;
  person_id: string;
  kind: string;
  level: string | null;
  evidence_reference: string | null;
  valid_from: Timestamp;
  valid_to: NullableTimestamp;
  status: Generated<QualificationStatus>;
  verified_by: Json<Record<string, unknown>> | null;
  verified_by_person_id: string | null;
  verified_at: NullableTimestamp;
  status_reason: string | null;
  status_changed_at: NullableTimestamp;
  recorded_by: Json<Record<string, unknown>>;
  recorded_by_person_id: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type AssignmentKind = 'official' | 'coach' | 'supervisor' | 'organizer';
export type AssignmentTargetType = 'fixture' | 'event' | 'session';

export interface AssignmentRequirementsTable {
  id: string;
  organization_id: string;
  facility_id: string;
  target_type: AssignmentTargetType;
  target_id: string;
  fixture_id: string | null;
  scheduling_event_id: string | null;
  offering_session_id: string | null;
  offering_id: string | null;
  kind: AssignmentKind;
  role: string;
  required_count: number;
  must_be_accepted: Generated<boolean>;
  required_qualifications: Generated<string[]>;
  created_by: Json<Record<string, unknown>>;
  /**
   * Retirement (migration 0704, WRK-02): when, why and by whom, all three or none. A retired
   * requirement is final (trigger `assignment_requirements_retirement_guard`) and accepts no new
   * live assignment (trigger `assignments_requirement_not_retired`).
   */
  retired_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  retired_reason: ColumnType<string | null, string | null | undefined, string | null>;
  retired_by: ColumnType<Record<string, unknown> | null, string | null | undefined, string | null>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type AssignmentStatusValue =
  'proposed' | 'offered' | 'accepted' | 'declined' | 'withdrawn' | 'completed';
export type AssignmentEngagement = 'regular' | 'temporary' | 'substitute';
export type AssignmentAccessStatus = 'not_applicable' | 'pending' | 'granted' | 'failed' | 'ended';

export interface AssignmentsTable {
  id: string;
  organization_id: string;
  facility_id: string;
  person_id: string;
  kind: AssignmentKind;
  target_type: AssignmentTargetType;
  target_id: string;
  fixture_id: string | null;
  scheduling_event_id: string | null;
  offering_session_id: string | null;
  offering_id: string | null;
  target_title: string;
  role: string;
  slot: Generated<number>;
  engagement: Generated<AssignmentEngagement>;
  status: Generated<AssignmentStatusValue>;
  scheduled_start: Timestamp;
  scheduled_end: Timestamp;
  turnaround_minutes: Generated<number>;
  committed_end: Timestamp;
  committed: GeneratedRange;
  replaces_assignment_id: string | null;
  offered_at: NullableTimestamp;
  /** 0781: who made the offer; null for a proposal, a system offer and offers made before it. */
  offered_by_person_id: Generated<string | null>;
  responded_at: NullableTimestamp;
  accepted_at: NullableTimestamp;
  declined_at: NullableTimestamp;
  decline_reason: string | null;
  withdrawn_at: NullableTimestamp;
  withdrawn_reason: string | null;
  withdrawn_by: Json<Record<string, unknown>> | null;
  completed_at: NullableTimestamp;
  completed_by: Json<Record<string, unknown>> | null;
  access_status: Generated<AssignmentAccessStatus>;
  access_membership_id: string | null;
  access_from: NullableTimestamp;
  access_until: NullableTimestamp;
  created_by: Json<Record<string, unknown>>;
  created_by_person_id: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface FeeExportBatchesTable {
  id: string;
  organization_id: string;
  currency: string;
  submission_count: number;
  total_minor: MinorUnits;
  lines: Json<Array<Record<string, unknown>>>;
  note: string | null;
  created_by: Json<Record<string, unknown>>;
  created_by_person_id: string | null;
  operation_id: string | null;
  created_at: GeneratedTimestamp;
}

export type FeeSubmissionStatus = 'submitted' | 'approved' | 'adjusted' | 'rejected' | 'exported';
export interface FeeSubmissionsTable {
  id: string;
  organization_id: string;
  assignment_id: string;
  person_id: string;
  rate_basis: Json<Record<string, unknown>>;
  computed_amount_minor: MinorUnits;
  submitted_amount_minor: MinorUnits;
  currency: string;
  note: string | null;
  status: Generated<FeeSubmissionStatus>;
  submitted_by: Json<Record<string, unknown>>;
  submitted_at: Timestamp;
  approved_amount_minor: ColumnType<number | null, number | null, number | null>;
  approver: Json<Record<string, unknown>> | null;
  approver_person_id: string | null;
  approved_at: NullableTimestamp;
  rejected_at: NullableTimestamp;
  rejection_reason: string | null;
  export_batch_id: string | null;
  exported_at: NullableTimestamp;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface FeeAdjustmentsTable {
  id: string;
  organization_id: string;
  fee_submission_id: string;
  sequence: number;
  previous_amount_minor: MinorUnits;
  adjusted_amount_minor: MinorUnits;
  currency: string;
  reason: string;
  adjusted_by: Json<Record<string, unknown>>;
  adjusted_by_person_id: string | null;
  adjusted_at: Timestamp;
  created_at: GeneratedTimestamp;
}

/** The communications kinds of the notices workforce composes to assignees (WRK-04). */
export type AssignmentNoticeKind = 'assignment_offer' | 'schedule_changed' | 'cancellation';

/**
 * What workforce told an assignee about an assignment (migration 0705, WRK-04, SPK-COMMS-005):
 * one append-only row per composed notice, with the communications notification it became and the
 * activity time it stated. `sequence` orders one assignment's rows.
 */
export interface AssignmentNoticesTable {
  id: string;
  organization_id: string;
  assignment_id: string;
  sequence: number;
  notice_kind: AssignmentNoticeKind;
  notification_id: string;
  source_event_id: string;
  stated_start: Timestamp;
  stated_end: Timestamp;
  created_at: GeneratedTimestamp;
}

export interface WorkforceTables {
  availability: AvailabilityTable;
  qualifications: QualificationsTable;
  assignment_requirements: AssignmentRequirementsTable;
  assignments: AssignmentsTable;
  assignment_notices: AssignmentNoticesTable;
  fee_export_batches: FeeExportBatchesTable;
  fee_submissions: FeeSubmissionsTable;
  fee_adjustments: FeeAdjustmentsTable;
}
