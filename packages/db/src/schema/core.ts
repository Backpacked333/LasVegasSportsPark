import type { ColumnType, Generated, JSONColumnType } from 'kysely';

/** Timestamp columns: read as Date, written as Date or ISO string. */
export type Timestamp = ColumnType<Date, Date | string, Date | string>;
export type NullableTimestamp = ColumnType<Date | null, Date | string | null, Date | string | null>;
export type GeneratedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;
/** bigint minor units are parsed to JavaScript numbers by the drivers (safe-integer checked). */
export type MinorUnits = ColumnType<number, number, number>;
export type JsonObject = Record<string, unknown> | unknown[];
export type Json<T extends object | null = JsonObject> = JSONColumnType<T>;
/** JSON column with a database default (Kysely's Generated<> does not unwrap ColumnType). */
export type GeneratedJson<T extends object | null = JsonObject> = ColumnType<
  T,
  string | undefined,
  string
>;

export type OrganizationStatus = 'active' | 'suspended' | 'archived';
export interface OrganizationsTable {
  id: string;
  slug: string;
  name: string;
  status: Generated<OrganizationStatus>;
  settings: GeneratedJson<Record<string, unknown>>;
  /** ISO 4217 code; null until configured (0018, SPK-PAY-001). */
  default_currency: Generated<string | null>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type FacilityStatus = 'active' | 'closed' | 'archived';
export interface FacilitiesTable {
  id: string;
  organization_id: string;
  slug: string;
  name: string;
  timezone: string;
  address: Json<Record<string, unknown>> | null;
  status: Generated<FacilityStatus>;
  settings: GeneratedJson<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface AuditRecordsTable {
  id: string;
  organization_id: string;
  occurred_at: GeneratedTimestamp;
  actor: Json<Record<string, unknown>>;
  action: string;
  target_type: string;
  target_id: string;
  before_revision: number | null;
  after_revision: number | null;
  reason: string | null;
  correlation_id: string | null;
  operation_id: string | null;
  details: GeneratedJson<Record<string, unknown>>;
}

export type OperationStatusValue =
  'pending' | 'running' | 'succeeded' | 'failed' | 'recovery_required' | 'compensated';
export interface OperationsTable {
  id: string;
  organization_id: string;
  kind: string;
  status: OperationStatusValue;
  requested_by: Json<Record<string, unknown>>;
  correlation_id: string | null;
  input: Json<JsonObject> | null;
  result: Json<JsonObject> | null;
  error: Json<{ code: string; message: string; details?: unknown }> | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
  completed_at: NullableTimestamp;
  /** The owning module's read action for the outcome (0006); null: the kernel's operations.read. */
  read_action: ColumnType<string | null, string | null | undefined, never>;
  facility_id: ColumnType<string | null, string | null | undefined, never>;
  subject_person_ids: ColumnType<string[], string[] | undefined, never>;
}

export interface IdempotencyKeysTable {
  organization_id: string;
  scope_key: string;
  idempotency_key: string;
  request_hash: string;
  status: 'in_progress' | 'completed';
  response_status: number | null;
  response_body: Json<JsonObject> | null;
  operation_id: string | null;
  created_at: GeneratedTimestamp;
  completed_at: NullableTimestamp;
  expires_at: Timestamp;
  /** The claim currently holding an in-progress key (migration 0002, §4.9). */
  claim_token: ColumnType<string | null, string | null | undefined, string | null>;
  /** Until when that claim is reserved; a retry may take over a lapsed claim that committed nothing. */
  locked_until: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
  /** Set inside the business transaction when the request's command committed changes. */
  committed_at: ColumnType<Date | null, Date | string | null | undefined, Date | string | null>;
}

export type OutboxStatus = 'pending' | 'dispatched' | 'dead';
export interface OutboxEventsTable {
  id: string;
  organization_id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Json<JsonObject>;
  occurred_at: GeneratedTimestamp;
  correlation_id: string | null;
  causation_id: string | null;
  operation_id: string | null;
  status: Generated<OutboxStatus>;
  available_at: GeneratedTimestamp;
  attempts: Generated<number>;
  max_attempts: Generated<number>;
  last_error: string | null;
  locked_by: string | null;
  locked_until: NullableTimestamp;
  dispatched_at: NullableTimestamp;
  failure_owner: string | null;
  /**
   * The handlers the producing build registered for this event type when it was written
   * (migration 0013, R3-OPERATIONS-01); null for rows written before. The event is settled only
   * once each of them has run (or is retired) in the processing build.
   */
  expected_handlers: string[] | null;
  /** How often the dead letter was replayed, and when last (migration 0014, R3-OPERATIONS-03). */
  replay_count: Generated<number>;
  replayed_at: NullableTimestamp;
  /**
   * When the event was first left waiting for a handler its producing build expected and the
   * processing build lacks (migration 0015, §5.11); null while it is not waiting and once settled.
   */
  waiting_since: NullableTimestamp;
}

export type InboxStatus = 'received' | 'processed' | 'failed' | 'ignored' | 'dead';
export interface InboxEventsTable {
  id: string;
  provider: string;
  provider_event_id: string;
  organization_id: string | null;
  event_type: string;
  payload: Json<JsonObject>;
  signature_verified: Generated<boolean>;
  received_at: GeneratedTimestamp;
  status: Generated<InboxStatus>;
  attempts: Generated<number>;
  last_error: string | null;
  processed_at: NullableTimestamp;
  /** Next attempt time; failures back off like outbox events (migration 0003, §4.12). */
  available_at: GeneratedTimestamp;
  max_attempts: Generated<number>;
  failure_owner: string | null;
  locked_by: string | null;
  locked_until: NullableTimestamp;
  /**
   * The consumption names (`inbox:<provider>:<handler>`) the recording build registered for the
   * provider (migration 0013, R3-OPERATIONS-01); null for rows recorded before.
   */
  expected_handlers: string[] | null;
  /** How often the dead letter was replayed, and when last (migration 0014, R3-OPERATIONS-03). */
  replay_count: Generated<number>;
  replayed_at: NullableTimestamp;
  /** When the event was first left waiting for a missing handler (migration 0015, §5.11). */
  waiting_since: NullableTimestamp;
}

export interface EventConsumptionsTable {
  handler: string;
  event_id: string;
  consumed_at: GeneratedTimestamp;
}

export interface JobAttemptsTable {
  id: string;
  organization_id: string | null;
  source: 'outbox' | 'inbox' | 'scheduled';
  source_id: string;
  handler: string;
  attempt_number: number;
  worker_id: string;
  started_at: GeneratedTimestamp;
  finished_at: NullableTimestamp;
  outcome: 'succeeded' | 'failed' | 'skipped' | null;
  error: string | null;
  correlation_id: string | null;
}

export type ExceptionSeverity = 'info' | 'warning' | 'high' | 'critical';
export type ExceptionStatus = 'open' | 'acknowledged' | 'resolved' | 'closed';
export interface OperationalExceptionsTable {
  id: string;
  organization_id: string;
  facility_id: string | null;
  category: string;
  severity: ExceptionSeverity;
  /**
   * Migration 0017 (R4-CARRY-02): derived by the database from `severity` (critical 0, high 1,
   * warning 2, info 3) and never written; the open-exception order and index use it.
   */
  severity_rank: ColumnType<number, never, never>;
  title: string;
  affected_type: string | null;
  affected_id: string | null;
  owner_queue: string;
  status: Generated<ExceptionStatus>;
  opened_at: GeneratedTimestamp;
  deadline_at: NullableTimestamp;
  acknowledged_at: NullableTimestamp;
  resolved_at: NullableTimestamp;
  closed_at: NullableTimestamp;
  resolution: Json<JsonObject> | null;
  details: GeneratedJson<Record<string, unknown>>;
  dedupe_key: string | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

/** §4.12 periodic job leases (migration 0007, K-06): shared infrastructure, no organization. */
export interface PeriodicJobLeasesTable {
  job_name: string;
  locked_by: string | null;
  locked_until: NullableTimestamp;
  last_started_at: NullableTimestamp;
  last_finished_at: NullableTimestamp;
  last_succeeded_at: NullableTimestamp;
  last_error: string | null;
  consecutive_failures: Generated<number>;
  run_count: Generated<number>;
}

/** §1.6 per-organization capability switches (migration 0011, K-12); no row = disabled. */
export interface OrganizationCapabilitiesTable {
  organization_id: string;
  capability: string;
  enabled: boolean;
  decision_reference: string;
  reason: string;
  changed_by: Json<Record<string, unknown>>;
  changed_at: Timestamp;
  revision: Generated<number>;
}

/** Append-only history of every capability change (migration 0011, forbid_mutation). */
export interface OrganizationCapabilityChangesTable {
  id: string;
  organization_id: string;
  capability: string;
  enabled: boolean;
  decision_reference: string;
  reason: string;
  changed_by: Json<Record<string, unknown>>;
  changed_at: Timestamp;
  revision: number;
  correlation_id: string | null;
}

export interface SchemaMigrationsTable {
  version: string;
  name: string;
  checksum: string;
  applied_at: GeneratedTimestamp;
}

/** Fixed-window request counters (migration 0019, §4.14 rate-limited recovery). */
export interface RateLimitBucketsTable {
  bucket_key: string;
  window_start: Timestamp;
  count: number;
}

/**
 * Every restore of this database from a backup (migration 0026, §5.8, SPK-AT-028; recovery
 * runbook §5.3), written by `db:restore` once the restore matched its manifest. Platform-wide
 * like `schema_migrations` (no organization); append-only (forbid_mutation).
 */
export interface DatabaseRestoresTable {
  id: string;
  backup_id: string;
  backup_taken_at: Timestamp;
  migrations_digest: string;
  restored_at: Timestamp;
  restored_by: string;
  app_version: string | null;
  schema_current: boolean;
  verification: GeneratedJson<Record<string, unknown>>;
  created_at: GeneratedTimestamp;
}

/**
 * Every scheduled backup that reached its destinations (migration 0027, §5.8, §5.11). Platform-wide
 * (no organization); append-only (forbid_mutation).
 */
export interface DatabaseBackupsTable {
  id: string;
  backup_id: string;
  taken_at: Timestamp;
  file_name: string;
  size_bytes: number;
  sha256: string;
  encrypted: boolean;
  destinations: string[];
  migrations_digest: string;
  app_version: string | null;
  created_at: GeneratedTimestamp;
}

/** Every test restore of a backup into a throwaway database (migration 0027); append-only. */
export interface DatabaseBackupChecksTable {
  id: string;
  backup_id: string;
  checked_at: Timestamp;
  passed: boolean;
  detail: GeneratedJson<Record<string, unknown>>;
  created_at: GeneratedTimestamp;
}

/** What stood in the way of a backup (migration 0045). */
export type BackupFailureKind =
  'disk_full' | 'folder' | 'storage_refused' | 'storage_away' | 'database' | 'settings' | 'other';

/** Every attempt to back up the database that failed (migration 0045); append-only. */
export interface DatabaseBackupFailuresTable {
  id: string;
  kind: BackupFailureKind;
  app_version: string | null;
  created_at: GeneratedTimestamp;
}

export interface CoreTables {
  organizations: OrganizationsTable;
  facilities: FacilitiesTable;
  audit_records: AuditRecordsTable;
  operations: OperationsTable;
  idempotency_keys: IdempotencyKeysTable;
  outbox_events: OutboxEventsTable;
  inbox_events: InboxEventsTable;
  event_consumptions: EventConsumptionsTable;
  job_attempts: JobAttemptsTable;
  operational_exceptions: OperationalExceptionsTable;
  periodic_job_leases: PeriodicJobLeasesTable;
  rate_limit_buckets: RateLimitBucketsTable;
  database_restores: DatabaseRestoresTable;
  database_backups: DatabaseBackupsTable;
  database_backup_checks: DatabaseBackupChecksTable;
  database_backup_failures: DatabaseBackupFailuresTable;
  organization_capabilities: OrganizationCapabilitiesTable;
  organization_capability_changes: OrganizationCapabilityChangesTable;
  schema_migrations: SchemaMigrationsTable;
}
