/**
 * A person staff are about to add (SCR-S-20; SPK-IAM-001, SPK-IAM-002, SPK-IAM-007, §4.14): what the
 * form holds, what is checked before any request, the request bodies, and the searches that look
 * for a record the park already has. The typed values live in the form's state only.
 */
import type { Schema } from '@sportspark/api-client';
import type { GrantPermission } from './people';

export const CREATE_PERSON_ACTION = 'identity.create_person';

type CreatePerson = Schema<'CreatePersonRequest'>;
export type ContactKind = 'email' | 'phone';

export interface AdultDraft {
  givenName: string;
  familyName: string;
  dateOfBirth: string;
  phone: string;
  email: string;
  /** Contacts staff confirmed with the customer in person: recorded as verified. */
  confirmed: ContactKind[];
}

export interface ChildDraft {
  /** Stays the same while the form is open, so each child keeps its own saved steps. */
  key: string;
  givenName: string;
  familyName: string;
  dateOfBirth: string;
}

export const EMPTY_ADULT: AdultDraft = {
  givenName: '',
  familyName: '',
  dateOfBirth: '',
  phone: '',
  email: '',
  confirmed: [],
};

/** Kept with the audit record of a contact staff marked as confirmed. */
export const CONFIRMED_REASON = 'Confirmed with the customer in person';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * A phone number as it is kept: with its country code, so it matches the number a sign-in proves.
 * Ten digits (or eleven starting with 1) are taken as a United States or Canadian number.
 */
export function phoneForRecord(input: string): string {
  const trimmed = input.trim();
  const digits = trimmed.replace(/[^\d]/g, '');
  if (trimmed.startsWith('+')) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  return trimmed.replace(/[\s().-]/g, '');
}

export function contactProblem(kind: ContactKind, value: string): string | null {
  const trimmed = value.trim();
  if (kind === 'email') {
    return EMAIL.test(trimmed) && trimmed.length <= 320
      ? null
      : 'Enter a full email address, such as name@example.com.';
  }
  const digits = trimmed.replace(/\D/g, '');
  return digits.length >= 7 && digits.length <= 15 && !/[A-Za-z]/.test(trimmed)
    ? null
    : 'Enter a full phone number with its area code.';
}

function ageOn(dateOfBirth: string, today: string): number {
  const [y = 0, m = 0, d = 0] = dateOfBirth.split('-').map(Number);
  const [ty = 0, tm = 0, td = 0] = today.split('-').map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

const ADULT_AGE = 18;

const nameProblem = (value: string, which: string) =>
  value.trim().length === 0
    ? `Enter the ${which} name.`
    : value.trim().length > 200
      ? 'Use at most 200 characters.'
      : null;

export type Problems = Record<string, string>;

/** `today` is the facility-independent calendar date the browser shows (`YYYY-MM-DD`). */
export function adultProblems(draft: AdultDraft, today: string): Problems {
  const problems: Problems = {};
  const given = nameProblem(draft.givenName, 'first');
  const family = nameProblem(draft.familyName, 'last');
  if (given) problems['givenName'] = given;
  if (family) problems['familyName'] = family;
  if (draft.dateOfBirth) {
    if (draft.dateOfBirth > today) problems['dateOfBirth'] = 'This date is in the future.';
    else if (ageOn(draft.dateOfBirth, today) < ADULT_AGE) {
      problems['dateOfBirth'] = 'This date makes them under 18. Add them as a child instead.';
    }
  }
  const phone = draft.phone.trim() ? contactProblem('phone', draft.phone) : null;
  const email = draft.email.trim() ? contactProblem('email', draft.email) : null;
  if (phone) problems['phone'] = phone;
  if (email) problems['email'] = email;
  if (!draft.phone.trim() && !draft.email.trim()) {
    problems['phone'] = 'Enter a phone number or an email address, so the park can reach them.';
  }
  return problems;
}

export function childProblems(draft: ChildDraft, today: string): Problems {
  const problems: Problems = {};
  const given = nameProblem(draft.givenName, 'first');
  const family = nameProblem(draft.familyName, 'last');
  if (given) problems['givenName'] = given;
  if (family) problems['familyName'] = family;
  if (!draft.dateOfBirth) {
    problems['dateOfBirth'] = 'Enter the date of birth. Age limits are checked with it.';
  } else if (draft.dateOfBirth > today) problems['dateOfBirth'] = 'This date is in the future.';
  else if (ageOn(draft.dateOfBirth, today) >= ADULT_AGE) {
    problems['dateOfBirth'] = 'This date makes them 18 or older. Add them as an adult instead.';
  }
  return problems;
}

export function adultBody(draft: AdultDraft): CreatePerson {
  const contactPoints = (['phone', 'email'] as const)
    .filter((kind) => draft[kind].trim())
    .map((kind) => ({
      kind,
      value: kind === 'phone' ? phoneForRecord(draft.phone) : draft.email.trim(),
      isPrimary: true,
      verified: draft.confirmed.includes(kind),
    }));
  return {
    kind: 'adult',
    givenName: draft.givenName.trim(),
    familyName: draft.familyName.trim(),
    ...(draft.dateOfBirth ? { dateOfBirth: draft.dateOfBirth } : {}),
    contactPoints,
    ...(contactPoints.some((c) => c.verified) ? { reason: CONFIRMED_REASON } : {}),
  };
}

export function childBody(draft: ChildDraft): CreatePerson {
  return {
    kind: 'child',
    givenName: draft.givenName.trim(),
    familyName: draft.familyName.trim(),
    dateOfBirth: draft.dateOfBirth,
    contactPoints: [],
  };
}

/** What to search for before a record is added: each contact, and the name. */
export function searchesFor(draft: {
  givenName: string;
  familyName: string;
  phone?: string;
  email?: string;
}): string[] {
  const phone = draft.phone?.trim() ?? '';
  const email = draft.email?.trim() ?? '';
  const name = `${draft.givenName.trim()} ${draft.familyName.trim()}`.trim();
  return [phone ? phoneForRecord(phone) : '', email, name].filter((term) => term.length >= 2);
}

/**
 * A form filled from what was typed in a search box: a name, or a contact. "Dana Whitfield" is
 * first and last name; one word is the last name only when nothing else says so.
 */
export function draftFromSearch(term: string): AdultDraft {
  const typed = term.trim();
  if (typed.includes('@')) return { ...EMPTY_ADULT, email: typed };
  if (/^[+\d\s().-]+$/.test(typed)) return { ...EMPTY_ADULT, phone: typed };
  const [given = '', ...rest] = typed.split(/\s+/);
  return { ...EMPTY_ADULT, givenName: given, familyName: rest.join(' ') };
}

/**
 * What a parent may do for a child, in words. All of them, as when a parent adds a child in the app.
 * The screens ask through `useGuardianPermissions`, which leaves out taking the child home while
 * nobody checks it (DEC-075).
 */
export const GUARDIAN_PERMISSIONS: readonly { value: GrantPermission; label: string }[] = [
  { value: 'view', label: 'See their schedule and record' },
  { value: 'register', label: 'Register them and correct their details' },
  { value: 'pay', label: 'Pay for them' },
  { value: 'receive_messages', label: 'Get messages about them' },
  { value: 'complete_forms', label: 'Sign forms for them' },
  { value: 'collect', label: 'Take them home afterwards' },
];

/** What is recorded: a parent who may do everything asked holds what was not asked as well. */
export function recordedPermissions(
  allowed: readonly GrantPermission[],
  asked: typeof GUARDIAN_PERMISSIONS,
): GrantPermission[] {
  return asked.every((p) => allowed.includes(p.value))
    ? GUARDIAN_PERMISSIONS.map((p) => p.value)
    : [...allowed];
}

/** The date the browser shows today, as the API writes dates. */
export function localDate(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}
