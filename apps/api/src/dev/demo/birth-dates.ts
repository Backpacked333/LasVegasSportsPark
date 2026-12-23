/**
 * A date of birth that makes a child `age` today and for six months either side (tour issue 3-7:
 * born on December 1, Leo was 6 in December, 5 on an activity's start date in November, and the
 * app showed both). The birthday is half a year from the seed day, so an activity's reference
 * date in the coming or past months gives the same age as today.
 */
export function birthDateFor(today: string, age: number): string {
  const year = Number(today.slice(0, 4));
  const month = Number(today.slice(5, 7));
  const back = month - 6;
  const birthYear = year - age - (back <= 0 ? 1 : 0);
  const birthMonth = back <= 0 ? back + 12 : back;
  return `${birthYear}-${String(birthMonth).padStart(2, '0')}-15`;
}
