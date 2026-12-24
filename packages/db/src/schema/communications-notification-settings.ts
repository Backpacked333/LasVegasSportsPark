import type { Generated } from 'kysely';
import type { GeneratedTimestamp, Json, NullableTimestamp, Timestamp } from './core';
import type { DeliveryChannel } from './communications';

/**
 * Notice topics, participant mutes, quiet hours and the delivery decisions that follow them
 * (migration 1077; SPK-COMMS-011, proposed amendment PA-20; capability `notification_topics`,
 * DEC-124).
 */
export type NotificationTopicStored = 'reminders' | 'coach_requests' | 'results';
export type NotificationTopicDecided = NotificationTopicStored | 'new_programs';

export interface NotificationTopicPreferencesTable {
  id: string;
  organization_id: string;
  person_id: string;
  topic: NotificationTopicStored;
  enabled: boolean;
  updated_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface NotificationParticipantMutesTable {
  id: string;
  organization_id: string;
  person_id: string;
  participant_person_id: string;
  muted: boolean;
  updated_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface NotificationQuietHoursTable {
  id: string;
  organization_id: string;
  person_id: string;
  facility_id: string;
  enabled: boolean;
  start_minute: number;
  end_minute: number;
  updated_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export type DeliveryPreferenceDecision = 'not_sent' | 'held';
export type DeliveryPreferenceReason = 'topic_off' | 'participant_muted' | 'quiet_hours';

/** Append-only (`forbid_mutation`). */
export interface DeliveryPreferenceDecisionsTable {
  id: string;
  organization_id: string;
  notification_id: string;
  recipient_id: string;
  person_id: string;
  channel: DeliveryChannel;
  decision: DeliveryPreferenceDecision;
  reason: DeliveryPreferenceReason;
  topic: NotificationTopicDecided;
  delivery_attempt_id: string | null;
  held_until: NullableTimestamp;
  decided_at: Timestamp;
  created_at: GeneratedTimestamp;
}

export interface CommunicationsNotificationSettingsTables {
  notification_topic_preferences: NotificationTopicPreferencesTable;
  notification_participant_mutes: NotificationParticipantMutesTable;
  notification_quiet_hours: NotificationQuietHoursTable;
  delivery_preference_decisions: DeliveryPreferenceDecisionsTable;
}
