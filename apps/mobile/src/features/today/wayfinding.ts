/**
 * How to get to a space: the gate it is reached through and recorded walking minutes
 * (`GET /v1/facilities/{id}/wayfinding`; handoff M 1b "North Complex · Gate B" and Directions,
 * M 1h "a 4 min walk"; INTERACTIONS 1b row 4).
 *
 * Recorded facts only. A space with no gate shows none and Directions falls back to the facility
 * address; a pair of spaces with no recorded walk shows no walk time. Nothing is estimated here.
 * A game names its space by id, and so does a session whose calendar item carries the id of its
 * space (`spaceResourceId`, when its place names exactly one). The id is matched first. Without
 * one, or when the id is not among the facility's recorded spaces, the place label is the
 * fallback: it matches a space when it is the space's name at that facility, or begins with it
 * before a " · " qualifier ("Court 2 · Indoor" is Court 2); letter case and punctuation are not
 * told apart ("Field 1, north half" is "Field 1 north half"). Any other label matches nothing.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { Linking, Platform } from 'react-native';
import { useApiQuery } from '../../api/useApiQuery';
import { useApiReads, useSignedIn } from './queries';

export type Wayfinding = Schema<'FacilityWayfinding'>;
export type Gate = Schema<'FacilityGate'>;

/** A space as a screen knows it: by id (a game's field, a session's space), by name, or both. */
export interface SpaceRef {
  facilityId: string | null | undefined;
  resourceId?: string | null;
  name?: string | null;
}

// Gates and walks change rarely; one read serves every card on the screen.
const STALE_MS = 10 * 60_000;

/** One facility's gates and walk times; nothing is read without a facility. */
export function useWayfinding(facilityId: string | null | undefined) {
  return useApiQuery({
    path: '/facilities/{id}/wayfinding',
    request: { path: { id: facilityId ?? '' } },
    enabled: useSignedIn() && !!facilityId,
    staleTime: STALE_MS,
  });
}

/** The wayfinding of each facility on a screen (the Calendar week), by facility id. */
export function useWayfindings(facilityIds: readonly (string | null | undefined)[]) {
  // The caller's list is rebuilt on every render: the facilities in it are what the reads follow.
  const key = [...new Set(facilityIds.filter((id): id is string => !!id))].sort().join(',');
  const ids = useMemo(() => (key ? key.split(',') : []), [key]);
  const requests = useMemo(() => ids.map((id) => ({ path: { id } })), [ids]);
  const reads = useApiReads('/facilities/{id}/wayfinding', requests, useSignedIn());
  const map = new Map<string, Wayfinding>();
  ids.forEach((id, index) => {
    const data = reads[index]?.data;
    if (data) map.set(id, data);
  });
  return map;
}

/** A name as it is compared: its words, whatever the letter case and punctuation between them. */
function nameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** The recorded space a reference names, or null (not recorded, or another facility's read). */
export function spaceOf(wayfinding: Wayfinding | undefined, ref: SpaceRef) {
  if (!wayfinding || !ref.facilityId || wayfinding.facilityId !== ref.facilityId) return null;
  if (ref.resourceId) {
    const byId = wayfinding.spaces.find((space) => space.resourceId === ref.resourceId);
    if (byId) return byId;
  }
  const label = ref.name?.trim();
  if (!label) return null;
  // The whole label first, then what stands before its first " · " qualifier.
  for (const name of new Set([nameKey(label), nameKey(label.split(' · ')[0] ?? label)])) {
    if (!name) continue;
    const named = wayfinding.spaces.filter((space) => nameKey(space.name) === name);
    // Two spaces of one name cannot be told apart by a label: say nothing rather than guess.
    if (named.length > 1) return null;
    if (named.length === 1) return named[0] ?? null;
  }
  return null;
}

/**
 * The place to name for a session: its label, unless the id of its one space names another
 * recorded space. A session placed on one space by id alone carries the offering's label (the
 * family calendar's `place`), so "Court" would stand for "Court 2" while its gate and walk times
 * follow Court 2 (family walkthrough): the recorded space's own name is said instead. Without a
 * recorded space for the id the label stays, so nothing is guessed.
 */
export function placeLabel(wayfinding: Wayfinding | undefined, ref: SpaceRef): string | null {
  const label = ref.name?.trim() || null;
  if (!wayfinding || !ref.resourceId || !ref.facilityId) return label;
  if (wayfinding.facilityId !== ref.facilityId) return label;
  const byId = wayfinding.spaces.find((space) => space.resourceId === ref.resourceId);
  if (!byId) return label;
  if (label && spaceOf(wayfinding, { facilityId: ref.facilityId, name: label }) === byId) {
    return label;
  }
  return byId.name;
}

/** The gate a space is reached through, when one is recorded. */
export function gateOf(wayfinding: Wayfinding | undefined, ref: SpaceRef): Gate | null {
  const space = spaceOf(wayfinding, ref);
  if (!space?.gateId) return null;
  return wayfinding?.gates.find((gate) => gate.id === space.gateId) ?? null;
}

/** Recorded walking minutes between two spaces of one facility (either order), else null. */
export function walkMinutesBetween(
  wayfinding: Wayfinding | undefined,
  a: SpaceRef,
  b: SpaceRef,
): number | null {
  const from = spaceOf(wayfinding, a);
  const to = spaceOf(wayfinding, b);
  if (!wayfinding || !from || !to || from.resourceId === to.resourceId) return null;
  const walk = wayfinding.walkTimes.find(
    (w) =>
      (w.fromResourceId === from.resourceId && w.toResourceId === to.resourceId) ||
      (w.fromResourceId === to.resourceId && w.toResourceId === from.resourceId),
  );
  return walk?.minutes ?? null;
}

/** "North Complex · Gate B"; the site alone without a gate. */
export function siteWithGate(site: string, gate: Gate | null): string {
  if (!gate) return site;
  return site ? `${site} · ${gate.name}` : gate.name;
}

/** Where Directions goes: the gate's pin with a label, else an address to search for. */
export type MapsTarget =
  | { kind: 'pin'; latitude: number; longitude: number; label: string }
  | { kind: 'address'; query: string };

export function mapsTarget(
  gate: Gate | null,
  facilityName: string | null | undefined,
  addressQuery: string | null,
): MapsTarget | null {
  if (gate) {
    return {
      kind: 'pin',
      latitude: gate.latitude,
      longitude: gate.longitude,
      label: facilityName ? `${gate.name}, ${facilityName}` : gate.name,
    };
  }
  return addressQuery ? { kind: 'address', query: addressQuery } : null;
}

/** The maps link for a target on each platform (place names and a pin only, never a person). */
export function mapsUrl(target: MapsTarget, os: string = Platform.OS): string {
  if (target.kind === 'address') {
    const q = encodeURIComponent(target.query);
    if (os === 'ios') return `maps:0,0?q=${q}`;
    if (os === 'android') return `geo:0,0?q=${q}`;
    return `https://maps.apple.com/?q=${q}`;
  }
  const at = `${target.latitude},${target.longitude}`;
  const label = encodeURIComponent(target.label);
  if (os === 'ios') return `maps:0,0?ll=${at}&q=${label}`;
  if (os === 'android') return `geo:${at}?q=${at}(${label})`;
  return `https://maps.apple.com/?ll=${at}&q=${label}`;
}

/** Opens the device's maps app; a device with none simply does nothing. */
export function openMaps(target: MapsTarget): void {
  void Linking.openURL(mapsUrl(target)).catch(() => undefined);
}

/** What a screen reader hears before opening Directions. */
export function mapsHint(target: MapsTarget | null): string {
  return target?.kind === 'pin'
    ? `Opens your maps app at ${target.label}`
    : 'Opens your maps app at the facility';
}

/** The gate of one space, read with its facility's wayfinding (one cached read per facility). */
export function useGate(ref: SpaceRef): Gate | null {
  return gateOf(useWayfinding(ref.facilityId).data, ref);
}
