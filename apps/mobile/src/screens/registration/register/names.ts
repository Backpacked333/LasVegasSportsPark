/**
 * How people are named together in a registration.
 */
import { possessive } from '../../../copy/grammar';
import { LOADING_NAME } from '../../../features/registration/participants';

/** "Maya's place", "Maya and Leo's places", "Maya's places" (two weeks). */
export function heldForWords(names: readonly string[], lines: number): string {
  // "Your place" for the account holder, never "You's place" (family walkthrough issue 17), and
  // "The place" until every name is read, never "Loading name…'s place".
  const noun = lines > 1 ? 'places' : 'place';
  if (names.length === 0 || names.some((n) => n === LOADING_NAME)) return `The ${noun}`;
  return `${possessive(namesList(names))} ${noun}`;
}

/** "Maya", "Maya and Leo", "Maya, Leo and Ava". */
export function namesList(names: readonly string[]): string {
  return names.length <= 1
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
