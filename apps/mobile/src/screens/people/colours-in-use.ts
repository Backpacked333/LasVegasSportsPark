/**
 * Which person colours the family has taken; shared by adding a child and a child’s profile.
 */
import { colourOfSlot, type PersonColourKey } from '../../ui/person-colors';

/** Who in the family has each colour (by given name), for the picker's faded swatches. */
export function coloursInUse(
  people: readonly { givenName: string; self: boolean; slot: 'self' | number }[],
): Partial<Record<PersonColourKey, string[]>> {
  const used: Partial<Record<PersonColourKey, string[]>> = {};
  for (const person of people) {
    const colour = person.self ? null : colourOfSlot(person.slot);
    if (colour) used[colour] = [...(used[colour] ?? []), person.givenName];
  }
  return used;
}
