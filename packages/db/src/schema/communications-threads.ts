import type { Generated } from 'kysely';
import type { GeneratedTimestamp, Json, NullableTimestamp, Timestamp } from './core';

/**
 * Communications message threads (migration 1073; SPK-COMMS-010, proposed amendment PA-12,
 * DEC-108; capability `coach_messaging`): a family and a coach writing through the park, and the
 * team thread. Messages and their withdrawals are append-only.
 */
export type MessageThreadKindValue = 'direct' | 'team';
export type ThreadContextTypeValue = 'team_entry';
export type ThreadSideValue = 'family' | 'coach';

export interface MessageThreadsTable {
  id: string;
  organization_id: string;
  kind: MessageThreadKindValue;
  context_type: ThreadContextTypeValue;
  /** The competition module's team entry. No cross-module key. */
  context_id: string;
  /** Direct threads: the adult who writes. */
  customer_person_id: string | null;
  /** Direct threads: the participant the thread is about (the adult, or a child they act for). */
  subject_person_id: string | null;
  last_seq: Generated<number>;
  last_message_at: NullableTimestamp;
  opened_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type ThreadAboutTypeValue = 'fixture';
export interface ThreadMessagesTable {
  id: string;
  organization_id: string;
  thread_id: string;
  /** The thread's kind again, so the database refuses a family message in a team thread. */
  thread_kind: MessageThreadKindValue;
  seq: number;
  author_person_id: string;
  author_side: ThreadSideValue;
  body: string;
  about_type: ThreadAboutTypeValue | null;
  about_id: string | null;
  reply_to_message_id: string | null;
  correlation_id: string | null;
  created_at: Timestamp;
}

export interface ThreadMessageWithdrawalsTable {
  id: string;
  organization_id: string;
  message_id: string;
  withdrawn_by_person_id: string;
  withdrawn_by: Json<Record<string, unknown>>;
  reason: string | null;
  created_at: Timestamp;
}

export interface ThreadReadCursorsTable {
  id: string;
  organization_id: string;
  thread_id: string;
  reader_person_id: string;
  acting_for_person_id: string;
  side: ThreadSideValue;
  read_through_seq: number;
  read_at: Timestamp;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface CommunicationsThreadsTables {
  message_threads: MessageThreadsTable;
  thread_messages: ThreadMessagesTable;
  thread_message_withdrawals: ThreadMessageWithdrawalsTable;
  thread_read_cursors: ThreadReadCursorsTable;
}
