/**
 * Person colours (redesign handoff README "Person colours", BUILD_PLAN Phase 0; ADR-008 visual
 * system v2, **Proposed**): every member of a household keeps one colour everywhere: the filter
 * chip (`PersonFilter`), the calendar stripe and week-strip dot, the avatar ring and the initials
 * fallback (`Avatar` `personColor`).
 *
 * Assignment is deterministic:
 * - the account holder ("Me") always gets `theme.selfPersonColor`;
 * - a person whose family chose a colour keeps that one (SPK-IAM-008 **Proposed**, amendment
 *   PA-21, capability `person_colours`: the name stored with the person, read with their name);
 * - the other members, ordered by person id (ids are UUID v7, so this is the order the records
 *   were created in, the same on every device), take `theme.personColors` in turn: pink, blue,
 *   orange, teal, purple, then the list repeats. Colours someone chose are passed over while
 *   another is free, so two children share a colour only when the family chose it that way or
 *   there are more children than colours.
 *
 * So a family's first child is pink and the second blue in both themes (the same slot, the
 * theme's own value) until the family says otherwise. A colour is never the only cue: the name or
 * initials are always beside it.
 */
import type { PersonColor, Theme } from './theme';

/** A person's colour slot: the account holder's own, or an index into `theme.personColors`. */
export type PersonColorSlot = 'self' | number;

/** The colours a family may choose, in the order of `theme.personColors` (contracts `PERSON_COLOURS`). */
export const PERSON_COLOUR_KEYS = ['pink', 'blue', 'orange', 'teal', 'purple'] as const;
export type PersonColourKey = (typeof PERSON_COLOUR_KEYS)[number];

/** The slot of a chosen colour. */
export function slotOfColour(colour: PersonColourKey): number {
  return PERSON_COLOUR_KEYS.indexOf(colour);
}

/** The colour name of a child's slot ("pink"); null for the account holder's own colour. */
export function colourOfSlot(slot: PersonColorSlot): PersonColourKey | null {
  if (slot === 'self') return null;
  const count = PERSON_COLOUR_KEYS.length;
  return PERSON_COLOUR_KEYS[((slot % count) + count) % count] ?? null;
}

/**
 * The slot of each person of a household. `selfId` is the signed-in person (null when unknown:
 * then everyone is ordered as a child would be). `chosen` holds the colours families chose
 * (empty while the organization has not turned person colours on): with none chosen the
 * assignment is exactly the creation order.
 */
export function personColorSlots(
  personIds: readonly string[],
  selfId: string | null,
  chosen: ReadonlyMap<string, PersonColourKey> = new Map(),
): Map<string, PersonColorSlot> {
  const slots = new Map<string, PersonColorSlot>();
  const others = [...new Set(personIds)].filter((id) => id !== selfId).sort();
  if (selfId && personIds.includes(selfId)) slots.set(selfId, 'self');
  const taken = new Set<number>();
  for (const id of others) {
    const colour = chosen.get(id);
    if (colour) taken.add(slotOfColour(colour));
  }
  if (taken.size === 0) {
    others.forEach((id, index) => slots.set(id, index));
    return slots;
  }
  const count = PERSON_COLOUR_KEYS.length;
  const free = PERSON_COLOUR_KEYS.map((_, index) => index).filter((index) => !taken.has(index));
  let next = 0;
  for (const id of others) {
    const colour = chosen.get(id);
    if (colour) {
      slots.set(id, slotOfColour(colour));
      continue;
    }
    // Free colours first, in order; once they run out, every colour in turn.
    slots.set(id, next < free.length ? (free[next] as number) : (next - free.length) % count);
    next += 1;
  }
  return slots;
}

/** The colour of a slot in a theme. */
export function personColorOf(theme: Theme, slot: PersonColorSlot): PersonColor {
  if (slot === 'self') return theme.selfPersonColor;
  const list = theme.personColors;
  return list[((slot % list.length) + list.length) % list.length] as PersonColor;
}
