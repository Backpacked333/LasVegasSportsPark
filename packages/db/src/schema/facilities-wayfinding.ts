import type { Generated } from 'kysely';
import type { GeneratedTimestamp, Json } from './core';

/**
 * Facilities module: how a visitor reaches a space (migration 0976; SPK-UX-004, SPK-SCHED-008;
 * parent-app redesign M 1b, M 1h). Gates with a map pin, the gate a space is reached through and
 * walking minutes recorded by staff.
 */
export interface FacilityGatesTable {
  id: string;
  organization_id: string;
  facility_id: string;
  name: string;
  /** WGS 84 decimal degrees; `numeric(9, 6)` reads back as text. */
  latitude: string | number;
  longitude: string | number;
  created_by: Json<Record<string, unknown>>;
  updated_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface SpaceGatesTable {
  id: string;
  organization_id: string;
  facility_id: string;
  resource_id: string;
  gate_id: string;
  updated_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface WalkTimesTable {
  id: string;
  organization_id: string;
  facility_id: string;
  /** Exactly one origin: a gate, or a space (then `from_resource_id < to_resource_id`). */
  from_gate_id: string | null;
  from_resource_id: string | null;
  to_resource_id: string;
  minutes: number;
  updated_by: Json<Record<string, unknown>>;
  revision: Generated<number>;
  created_at: GeneratedTimestamp;
  updated_at: GeneratedTimestamp;
}

export interface FacilitiesWayfindingTables {
  facility_gates: FacilityGatesTable;
  space_gates: SpaceGatesTable;
  walk_times: WalkTimesTable;
}
