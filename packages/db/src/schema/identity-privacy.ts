import type { ColumnType, Generated } from 'kysely';
import type { GeneratedJson, GeneratedTimestamp, Json, NullableTimestamp, Timestamp } from './core';

/**
 * What accounts agreed to, requests to delete or copy a person's data, and the record of a
 * carried-out deletion (migrations 0131-0133, specification §4.7, §4.14, SPK-IAM-001).
 */
export type AgreementDocument = 'privacy' | 'terms' | 'guardian_statement';
export type AgreementClient = 'ios' | 'android' | 'web';
export interface AccountAgreementsTable {
  id: string;
  organization_id: string;
  account_id: string;
  person_id: string | null;
  document: AgreementDocument;
  version: string;
  child_person_id: string | null;
  client: AgreementClient;
  accepted_at: Timestamp;
  created_at: GeneratedTimestamp;
}

export type PrivacyRequestKind = 'delete' | 'export';
export type PrivacyRequestScope = 'account' | 'child';
export type PrivacyRequestStatus =
  'received' | 'in_progress' | 'completed' | 'declined' | 'withdrawn';
export type PrivacyRequestSource = 'app' | 'staff';
export interface PrivacyRequestsTable {
  id: string;
  organization_id: string;
  kind: PrivacyRequestKind;
  scope: PrivacyRequestScope;
  status: Generated<PrivacyRequestStatus>;
  source: PrivacyRequestSource;
  requested_by_account_id: string | null;
  requested_by_person_id: string | null;
  requested_by: Json<Record<string, unknown>>;
  note: string | null;
  requested_at: Timestamp;
  due_at: Timestamp;
  started_at: NullableTimestamp;
  started_by: Json<Record<string, unknown>> | null;
  closed_at: NullableTimestamp;
  closed_by: Json<Record<string, unknown>> | null;
  answer: string | null;
  payments_kept_until: ColumnType<string, string, string> | null;
  forms_kept_until: ColumnType<string, string, string> | null;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface PrivacyRequestSubjectsTable {
  organization_id: string;
  request_id: string;
  person_id: string;
  created_at: GeneratedTimestamp;
}

/** One carried-out deletion; it opens the way for `privacy_erase_text` in its own transaction. */
export interface PrivacyErasuresTable {
  id: string;
  organization_id: string;
  request_id: string;
  person_ids: string[];
  account_ids: string[];
  actor: Json<Record<string, unknown>>;
  started_at: Timestamp;
  finished_at: NullableTimestamp;
  counts: GeneratedJson<Record<string, number>>;
  transaction_id: Generated<string>;
  created_at: GeneratedTimestamp;
}

/** The columns of guarded tables that hold words a deletion may remove (seeded by migration). */
export interface PrivacyErasableColumnsTable {
  table_name: string;
  column_name: string;
}

export interface IdentityPrivacyTables {
  account_agreements: AccountAgreementsTable;
  privacy_requests: PrivacyRequestsTable;
  privacy_request_subjects: PrivacyRequestSubjectsTable;
  privacy_erasures: PrivacyErasuresTable;
  privacy_erasable_columns: PrivacyErasableColumnsTable;
}
