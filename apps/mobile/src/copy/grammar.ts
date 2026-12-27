/**
 * Small grammar for sentences built from names and counts (SPK-UX-010: plain words), so a screen
 * never writes "You's place" or "1 points".
 */

/** "Maya's", "Jess'", and "Your" for the account holder written as "You". */
export function possessive(name: string): string {
  if (name === 'You') return 'Your';
  if (name === 'you') return 'your';
  return /s$/u.test(name) ? `${name}'` : `${name}'s`;
}

/** "1 point", "3 points": the count with its noun in the right number. */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
