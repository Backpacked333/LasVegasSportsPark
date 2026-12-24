/**
 * The words a carried-out deletion looks for (§4.14): the names and contact details of the people
 * being erased, as PostgreSQL regular expressions for `privacy_erase_text` (migration 0133).
 *
 * Two strengths. A full name or a contact detail identifies the person wherever it stands, so it
 * is removed from every text a module declares. A first or last name on its own is somebody else's
 * name too, and so is an address or a number that a person who stays also has (a parent's own, typed
 * on the child's record): those are removed only from rows known to be about the person.
 */
export interface ErasedName {
  givenName: string;
  familyName: string;
  /** YYYY-MM-DD, removed from the rows about the person. */
  dateOfBirth?: string | null;
}

export interface ErasureTerms {
  names: {
    full: string;
    given: string;
    family: string;
    givenJson: string;
    familyJson: string;
    born: string | null;
  }[];
  /** Contact details nobody else has. */
  contacts: string[];
  /** Those, and the ones somebody who stays has too. */
  looseContacts: string[];
  /** Finds a text that may hold a full name or a contact detail. */
  search: string;
  /** The same, or a first or last name on its own, or a contact detail others have too. */
  looseSearch: string;
}

const escapeRegex = (text: string) => text.replace(/[\\^$.*+?()[\]{}|\-/]/g, '\\$&');
/** Any run of spaces in a name matches any run of spaces in the text. */
const words = (text: string) => text.trim().split(/\s+/).map(escapeRegex).join('\\s+');
const whole = (pattern: string) => `(?<!\\w)(?:${pattern})(?!\\w)`;

/** A phone number as people write it: the last ten digits, with or without separators. */
function phonePattern(value: string): string | null {
  const digits = value.replace(/\D/g, '');
  if (digits.length < 7) return null;
  return `(?<!\\d)(?:\\+?\\d{0,3}[ ().\\-]{0,3})?${[...digits.slice(-10)].join('[ ().\\-]{0,3}')}(?!\\d)`;
}

export function erasureTerms(
  people: readonly ErasedName[],
  contacts: readonly { kind: 'email' | 'phone'; value: string; shared?: boolean }[],
): ErasureTerms {
  const names = [
    ...new Map(
      people
        .map((p) => ({
          givenName: p.givenName.trim(),
          familyName: p.familyName.trim(),
          born: p.dateOfBirth ?? null,
        }))
        .filter((p) => p.givenName !== '' && p.familyName !== '')
        .map((p) => [`${p.givenName}\n${p.familyName}\n${p.born}`.toLowerCase(), p] as const),
    ).values(),
  ].map((p) => {
    const given = words(p.givenName);
    const family = words(p.familyName);
    return {
      full: whole(`${given}\\s+(?:\\w+\\.?\\s+)?${family}|${family}\\s*,?\\s+${given}`),
      given: whole(given),
      family: whole(family),
      givenJson: JSON.stringify(p.givenName),
      familyJson: JSON.stringify(p.familyName),
      born: p.born,
    };
  });
  const patternsOf = (some: typeof contacts) => [
    ...new Set(
      some.flatMap((c) => {
        if (c.value.trim() === '') return [];
        if (c.kind === 'email') {
          return [`(?<![\\w.+\\-])${escapeRegex(c.value.trim().toLowerCase())}(?![\\w\\-])`];
        }
        const phone = phonePattern(c.value);
        return phone ? [phone] : [];
      }),
    ),
  ];
  const patterns = patternsOf(contacts.filter((c) => !c.shared));
  const loosePatterns = patternsOf(contacts);
  const any = (some: string[], extra: string[]) =>
    [...some, ...names.flatMap((n) => [n.full, escapeRegex(n.givenJson)]), ...extra]
      .map((p) => `(?:${p})`)
      // With nobody and nothing to look for, a pattern no text matches.
      .join('|') || '(?!)';
  return {
    names,
    contacts: patterns,
    looseContacts: loosePatterns,
    search: any(patterns, []),
    looseSearch: any(
      loosePatterns,
      names.flatMap((n) => [n.given, n.family, ...(n.born ? [escapeRegex(n.born)] : [])]),
    ),
  };
}
