/**
 * Care notes as the redesign edits them (handoff M 5c; SPK-DISC-005, §4.14): the API keeps
 * operational notes of two kinds, `allergy` and `care_instruction`, each a short text. The editor
 * shows:
 *
 * - each allergy as a chip, its name and, when the text says one, its severity ("Peanuts ·
 *   severe"): the text is what staff read, so the severity is written into it in plain words;
 * - "If it happens": the first care instruction (the one a coach reads in an emergency);
 * - "Other notes for coaches": the second care instruction.
 *
 * Saving changes the notes the way the API corrects them: a note whose text changed or was removed
 * is retired (with its revision and a reason) and the new text is recorded as a new note
 * (`POST /v1/care-notes/{id}/retire`, `POST /v1/people/{id}/care-notes`). Pure: no requests here.
 *
 * Each note also says whether it shows as a flag at check-in (SPK-IAM-009 **Proposed**, amendment
 * PA-21, capability `care_note_flags`): a note whose flag alone changed is changed in place
 * (`POST /v1/care-notes/{id}/check-in-flag` with its revision); a new note is recorded with its
 * flag. With `flags: false` (the capability is off) the flag is neither sent nor changed.
 */
import type { Schema } from '@sportspark/api-client';

type CareNote = Schema<'CareNote'>;

export type Severity = 'mild' | 'moderate' | 'severe';
export const SEVERITIES: readonly Severity[] = ['mild', 'moderate', 'severe'];

export interface AllergyChip {
  /** The note it came from; null for one added in the editor. */
  noteId: string | null;
  name: string;
  severity: Severity | null;
  /** The note's full text as recorded (kept unchanged when the chip is). */
  text: string;
  /** Whether staff see it as a flag at check-in. */
  flag: boolean;
}

/** "Peanuts · severe" or "Peanuts. Carries a pen…": the chip's name and severity. */
export function allergyChip(
  note: Pick<CareNote, 'id' | 'body'> & { flagAtCheckIn?: boolean },
): AllergyChip {
  const flag = note.flagAtCheckIn ?? true;
  const text = note.body.trim();
  const match = /^(.*?)\s·\s(mild|moderate|severe)\b/iu.exec(text);
  if (match) {
    return {
      noteId: note.id,
      name: (match[1] as string).trim(),
      severity: (match[2] as string).toLowerCase() as Severity,
      text,
      flag,
    };
  }
  const name = (text.split(/[.;\n]/u)[0] ?? text).trim();
  return { noteId: note.id, name: name || text, severity: null, text, flag };
}

/** The text a new allergy is recorded with: "Peanuts · severe". */
export function allergyText(name: string, severity: Severity | null): string {
  return severity ? `${name.trim()} · ${severity}` : name.trim();
}

export interface CareDraft {
  allergies: AllergyChip[];
  ifItHappens: string;
  other: string;
  /** Whether each instruction shows as a flag at check-in. */
  ifItHappensFlag: boolean;
  otherFlag: boolean;
}

/** The active notes, oldest first, as the editor's draft. */
export function draftOf(notes: readonly CareNote[]): CareDraft {
  const active = [...notes]
    .filter((n) => n.status === 'active')
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  const instructions = active.filter((n) => n.kind === 'care_instruction');
  return {
    allergies: active.filter((n) => n.kind === 'allergy').map(allergyChip),
    ifItHappens: instructions[0]?.body ?? '',
    other: instructions[1]?.body ?? '',
    ifItHappensFlag: instructions[0]?.flagAtCheckIn ?? true,
    otherFlag: instructions[1]?.flagAtCheckIn ?? true,
  };
}

export function sameDraft(a: CareDraft, b: CareDraft): boolean {
  return (
    a.ifItHappens.trim() === b.ifItHappens.trim() &&
    a.other.trim() === b.other.trim() &&
    // An empty instruction has no note, so its flag is not a change.
    (!a.ifItHappens.trim() || a.ifItHappensFlag === b.ifItHappensFlag) &&
    (!a.other.trim() || a.otherFlag === b.otherFlag) &&
    a.allergies.length === b.allergies.length &&
    a.allergies.every(
      (x, i) =>
        x.noteId === b.allergies[i]?.noteId &&
        x.text === b.allergies[i]?.text &&
        x.flag === b.allergies[i]?.flag,
    )
  );
}

export type CareChange =
  | { kind: 'retire'; note: CareNote }
  | { kind: 'record'; noteKind: CareNote['kind']; body: string; flagAtCheckIn?: boolean }
  | { kind: 'flag'; note: CareNote; flagAtCheckIn: boolean };

/**
 * What saving `draft` sends, in order: retirements first, then new notes, then flags changed on
 * notes that stay. `flags` is whether the organization lets the family choose (off: no flag is
 * sent, so the API keeps its default and every note flags).
 */
export function careChanges(
  notes: readonly CareNote[],
  draft: CareDraft,
  options: { flags?: boolean } = {},
): CareChange[] {
  const flags = options.flags === true;
  const active = notes.filter((n) => n.status === 'active');
  const before = draftOf(notes);
  const retire: CareChange[] = [];
  const record: CareChange[] = [];
  const flag: CareChange[] = [];
  const flagOf = (value: boolean) => (flags ? { flagAtCheckIn: value } : {});
  const kept = new Map(draft.allergies.flatMap((a) => (a.noteId ? [[a.noteId, a] as const] : [])));
  for (const note of active.filter((n) => n.kind === 'allergy')) {
    const chip = kept.get(note.id);
    if (!chip) retire.push({ kind: 'retire', note });
    else if (flags && chip.flag !== note.flagAtCheckIn) {
      flag.push({ kind: 'flag', note, flagAtCheckIn: chip.flag });
    }
  }
  for (const chip of draft.allergies) {
    if (!chip.noteId) {
      record.push({ kind: 'record', noteKind: 'allergy', body: chip.text, ...flagOf(chip.flag) });
    }
  }
  const instructions = active
    .filter((n) => n.kind === 'care_instruction')
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt));
  const fields: [string, string, boolean, CareNote | undefined][] = [
    [before.ifItHappens, draft.ifItHappens, draft.ifItHappensFlag, instructions[0]],
    [before.other, draft.other, draft.otherFlag, instructions[1]],
  ];
  for (const [was, now, shows, note] of fields) {
    if (was.trim() === now.trim()) {
      if (flags && note && shows !== note.flagAtCheckIn) {
        flag.push({ kind: 'flag', note, flagAtCheckIn: shows });
      }
      continue;
    }
    if (note) retire.push({ kind: 'retire', note });
    if (now.trim()) {
      record.push({
        kind: 'record',
        noteKind: 'care_instruction',
        body: now.trim(),
        ...flagOf(shows),
      });
    }
  }
  return [...retire, ...record, ...flag];
}

/** "Peanut allergy · EpiPen in bag": one line for the child profile (M 3e). */
export function careSummary(notes: readonly CareNote[]): string {
  const draft = draftOf(notes);
  const parts = [
    ...draft.allergies.map((a) => `${a.name} allergy`),
    draft.ifItHappens ? (draft.ifItHappens.split(/[.;\n]/u)[0] ?? '').trim() : null,
  ].filter((p): p is string => !!p);
  return parts.length > 0 ? parts.join(' · ') : 'No care notes yet';
}

const ROLE_WORDS: Readonly<Record<string, string>> = {
  coach: 'coaches',
  front_desk: 'the desk',
  program_manager: 'program managers',
  league_manager: 'league managers',
  general_manager: 'managers',
  official: 'officials',
};

/** "Maya's coaches and the desk" from the roles the API says may read the notes. */
export function whoSees(givenName: string, roles: readonly string[]): string {
  const words = [...new Set(roles.flatMap((r) => (ROLE_WORDS[r] ? [ROLE_WORDS[r]] : [])))];
  if (words.length === 0) return 'the staff who need them';
  const named = words.map((w) => (w === 'coaches' ? `${givenName}'s coaches` : w));
  return named.length === 1
    ? (named[0] as string)
    : `${named.slice(0, -1).join(', ')} and ${named[named.length - 1]}`;
}
