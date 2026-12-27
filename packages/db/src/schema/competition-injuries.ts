import type { Json, Timestamp } from './core';

/** Migration 0486: a phone call to a hurt person's family (append-only; SPK-DISC-001, §4.14). */
export interface IncidentFamilyContactsTable {
  id: string;
  organization_id: string;
  incident_id: string;
  contacted_name: string;
  relationship: string | null;
  answered: boolean;
  contacted_at: Timestamp;
  recorded_by: Json<Record<string, unknown>>;
  recorded_by_person_id: string | null;
  recorded_at: Timestamp;
}

export interface CompetitionInjuriesTables {
  incident_family_contacts: IncidentFamilyContactsTable;
}
