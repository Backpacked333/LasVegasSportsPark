/**
 * Gates and walk times, the pure parts (SPK-UX-004; `GET /v1/facilities/{id}/wayfinding`): reading
 * what staff typed for a map pin and for minutes, and naming a recorded walk.
 */
import type { Schema } from '@sportspark/api-client';

export type Wayfinding = Schema<'FacilityWayfinding'>;

/** A typed latitude or longitude in decimal degrees within ±`limit`; null when it is not one. */
export function parseCoordinate(text: string, limit: 90 | 180): number | null {
  const trimmed = text.trim();
  if (!/^-?\d{1,3}(\.\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) && Math.abs(value) <= limit ? value : null;
}

/** Typed whole walking minutes from 1 to 120; null when it is not that. */
export function parseMinutes(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d{1,3}$/.test(trimmed)) return null;
  const value = Number(trimmed);
  return value >= 1 && value <= 120 ? value : null;
}

/** "36.114647, -115.172813" */
export function pinText(gate: { latitude: number; longitude: number }): string {
  return `${gate.latitude}, ${gate.longitude}`;
}

/** "Gate B to Field 2", "Field 2 and Court 2" (a walk between two spaces reads both ways). */
export function walkLabel(
  data: Pick<Wayfinding, 'gates' | 'spaces'>,
  walk: Schema<'WalkTime'>,
): string {
  const space = (id: string | null) =>
    data.spaces.find((s) => s.resourceId === id)?.name ?? 'A space no longer in the inventory';
  if (walk.fromGateId) {
    const gate = data.gates.find((g) => g.id === walk.fromGateId)?.name ?? 'A gate';
    return `${gate} to ${space(walk.toResourceId)}`;
  }
  return `${space(walk.fromResourceId)} and ${space(walk.toResourceId)}`;
}
