/**
 * Home "To do" (redesign handoff 1b, INTERACTIONS 1b rows 6 to 8, 3a): the things the family must
 * do, each acting in place: a fee opens the Pay sheet (2b), a missing or lapsed waiver the Sign
 * sheet (2c), a team invitation the Join sheet (3c).
 *
 * Sources, each answered by the API under its own authorization (the client only chooses whom to
 * ask about from `GET /v1/me`):
 * - fees: `GET /v1/obligations?debtorPersonId=&status=open` for the account holder and each person
 *   the account holds `pay` over (SPK-PAY-004/005); a balance with nothing left to pay is not a
 *   to-do;
 * - forms: `GET /v1/people/{id}/waivers` for each person the account may complete forms for
 *   (SPK-REG-011): a waiver `missing` or `lapsed` with a version in force that something the person
 *   is in now needs (`waiverIsDue`); and the forms a coming
 *   activity asks for that the person has not signed (`activity-forms.ts`, SPK-REG-009: an
 *   activity's own form, which a waiver accepted elsewhere does not cover; tour issue 4-1);
 * - invitations: `GET /v1/me/team-invitations?status=pending` (CMP-03), the ones still open.
 *
 * A read that fails or is not available leaves its rows out (never guessed); the screen shows the
 * failure where the rows would be.
 */
import { presentationForError, type Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { useOpenObligationReads } from '../money/due';
import { feeName, formatMoney } from '../money/format';
import {
  useApiReads,
  useCalendarWindow,
  SCHEDULE_WINDOW_DAYS,
  useSignedIn,
} from '../today/queries';
import { useKnownFacilityZone } from '../today/known-zone';
import { useNow } from '../../providers/AppProviders';
import { useActivityForms, type ActivityForm } from './activity-forms';
import { snoozedInvitations } from '../teams/snoozed-invitations';
import { waiverIsDue } from '../waivers/waivers';
import { holds, useHousehold, type HouseholdPerson } from './household';

type Obligation = Schema<'Obligation'>;
type PersonWaiver = Schema<'PersonWaiver'>;
type TeamInvitationView = Schema<'TeamInvitationView'>;

export type TodoItem =
  | {
      kind: 'pay';
      id: string;
      personId: string;
      /** The short name of what is owed ("Spring Rec League"); the row's one visible title. */
      title: string;
      /** The API's whole description, read to screen readers ("… · instalment 2 of 3 · Maya"). */
      label: string;
      obligation: Obligation;
      /** "$120" (whole amounts without cents, as the button shows them). */
      amount: string;
    }
  | {
      kind: 'sign';
      id: string;
      personId: string;
      title: string;
      waiver: PersonWaiver;
    }
  | {
      kind: 'form';
      id: string;
      personId: string;
      /** The form's title ("Liability waiver"), else "<activity> form" until it is read. */
      title: string;
      form: ActivityForm;
    }
  | {
      kind: 'join';
      id: string;
      personId: string;
      title: string;
      invitation: TeamInvitationView;
    };

/** "$120" for whole amounts, "$120.50" otherwise. */
export function shortMoney(amountMinor: number, currency: string): string {
  const full = formatMoney(amountMinor, currency);
  return full.replace(/\.00$/u, '');
}

/**
 * A fee's row words (handoff M 1b: "Spring Rec League" over "Maya · ▲ due Fri"). The API's
 * description is one line of parts joined by " · " ("Spring Rec League · instalment 2 of 3 ·
 * Maya"): the first part is the row's title, and a part that is exactly the given name of one
 * person of the household says whom the fee is for. Nothing is guessed: with no such part the
 * fee stays with the person who owes it. The whole description stays the row's spoken name.
 */
export function feeWords(
  description: string,
  people: readonly Pick<HouseholdPerson, 'id' | 'givenName'>[] = [],
): { title: string; personId: string | null } {
  const parts = description
    .split(' · ')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length < 2) return { title: description, personId: null };
  const named = parts.slice(1).flatMap((part) => {
    const matches = people.filter((p) => p.givenName === part);
    return matches.length === 1 ? [(matches[0] as { id: string }).id] : [];
  });
  return { title: parts[0] as string, personId: named.length === 1 ? (named[0] as string) : null };
}

/** Rough minutes to clear the list ("about 2 min"): paying and signing take longer than answering. */
const MINUTES: Readonly<Record<TodoItem['kind'], number>> = {
  pay: 0.75,
  sign: 0.75,
  form: 0.75,
  join: 0.5,
};

export function todoSummary(items: readonly TodoItem[]): string {
  if (items.length === 0) return '✓ All done';
  const minutes = Math.max(1, Math.round(items.reduce((sum, i) => sum + MINUTES[i.kind], 0)));
  return `${items.length} left · about ${minutes} min`;
}

/** The rows, in the design's order: fees, forms, invitations; each list by due date or name. */
export function todoItems(input: {
  obligations: readonly Obligation[];
  waivers: readonly { personId: string; waivers: readonly PersonWaiver[] }[];
  /** Forms coming activities ask for, not signed yet (`useActivityForms`). */
  forms?: readonly ActivityForm[];
  invitations: readonly TeamInvitationView[];
  selfId: string | null;
  /** The household, to name whom a fee is for from its description (`feeWords`). */
  people?: readonly Pick<HouseholdPerson, 'id' | 'givenName'>[];
  now: Date;
  /** Invitations hidden with "Not now" (id → until). */
  snoozed?: ReadonlyMap<string, number>;
  /** A counter the caller bumps when `snoozed` changed (it lives outside React state). */
  hidden?: number;
}): TodoItem[] {
  const pay: TodoItem[] = input.obligations
    .filter((o) => o.status === 'open' && o.totals.remainingMinor > 0)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt))
    .map((o) => {
      const words = feeWords(feeName(o.description), input.people);
      return {
        kind: 'pay',
        id: `pay:${o.id}`,
        personId: words.personId ?? o.debtor.personId ?? input.selfId ?? '',
        title: words.title,
        label: feeName(o.description),
        obligation: o,
        amount: shortMoney(o.totals.remainingMinor, o.totals.currency),
      };
    });
  const sign: TodoItem[] = input.waivers.flatMap(({ personId, waivers }) =>
    waivers
      .filter((w) => waiverIsDue(w) && w.currentVersion !== null)
      .map((w): TodoItem => ({
        kind: 'sign',
        id: `sign:${personId}:${w.policyKey}`,
        personId,
        title: w.title,
        waiver: w,
      })),
  );
  const forms: TodoItem[] = (input.forms ?? []).map((f) => ({
    kind: 'form',
    id: `form:${f.personId}:${f.policyVersionId}`,
    personId: f.personId,
    title: f.title ?? `${f.offeringName} form`,
    form: f,
  }));
  const join: TodoItem[] = input.invitations
    .filter((i) => i.effectiveStatus === 'pending')
    .filter((i) => (input.snoozed?.get(i.id) ?? 0) <= input.now.getTime())
    .map((i) => ({
      kind: 'join',
      id: `join:${i.id}`,
      personId: input.selfId ?? '',
      title: i.teamName,
      invitation: i,
    }));
  return [...pay, ...sign, ...forms, ...join];
}

/**
 * How many To do rows the whole family has (the Home tab's badge, handoff Shell row 2). The reads
 * are the same cached queries Home makes, so the badge updates after any pay, sign or join
 * without a refresh of its own. 0 while signed out or loading.
 */
export function useTodoCount(): number {
  const { people, selfId } = useHousehold();
  const reads = useTodoReads(people, selfId);
  const now = useNow();
  return todoItems({
    obligations: reads.obligations,
    waivers: reads.waivers,
    forms: reads.forms,
    invitations: reads.invitations,
    selfId,
    people,
    now,
    snoozed: snoozedInvitations(),
  }).length;
}

/** The To do reads for a household. */
export function useTodoReads(people: readonly HouseholdPerson[], selfId: string | null) {
  const signedIn = useSignedIn();
  // The account holder's own waivers too: the Forms page asks for them, so To do does (family
  // walkthrough issue 8: Forms listed three waivers, To do two).
  const signers = useMemo(() => people.filter((p) => holds(p, 'complete_forms')), [people]);
  const waiverRequests = useMemo(() => signers.map((p) => ({ path: { id: p.id } })), [signers]);
  // The same reads Payments counts "due in all" from (`money/due`), so the totals never differ.
  const obligations = useOpenObligationReads(people, signedIn && !!selfId);
  const waivers = useApiReads('/people/{id}/waivers', waiverRequests, signedIn && !!selfId);
  const invitations = useApiQuery({
    path: '/me/team-invitations',
    request: { query: { status: 'pending', limit: 50 } },
    enabled: signedIn && !!selfId,
  });
  // The forms coming activities ask for (tour issue 4-1): the calendar read Home already makes.
  const now = useNow(30_000);
  const zone = useKnownFacilityZone().zone;
  const calendar = useCalendarWindow(now, SCHEDULE_WINDOW_DAYS, zone);
  const activityForms = useActivityForms(people, calendar.data?.items ?? [], now);
  const reads = [...obligations, ...waivers];
  return {
    obligations: obligations.flatMap((r) => r.data?.items ?? []),
    waivers: waivers.flatMap((r, index) =>
      r.data ? [{ personId: signers[index]?.id ?? r.data.personId, waivers: r.data.waivers }] : [],
    ),
    forms: activityForms.forms,
    invitations: invitations.data?.items ?? [],
    loading:
      reads.some((r) => r.isPending) ||
      (invitations.data === undefined && invitations.error === null),
    /** What is due could not be read: nobody may be told that all is paid (SPK-UX-008). */
    dueError:
      obligations.find(
        (r) => r.data === undefined && r.error && presentationForError(r.error) !== 'unavailable',
      )?.error ?? null,
    updatedAt: [...reads.map((r) => r.updatedAt), invitations.updatedAt],
    refetch: () => {
      reads.forEach((r) => r.refetch());
      activityForms.refetch();
      void invitations.refetch();
    },
  };
}

/**
 * The people whose waiver or form to sign keeps them from checking in: a waiver whose approved
 * rule blocks (`enforcement: 'block'`, SPK-REG-011), as the desk's arrival check judges it, and a
 * form an activity requires (always held at the desk, SPK-REG-009; tour issue 4-1). A "warn"
 * waiver is still a To do, but the person may check in (tour issue 7).
 */
export function waiverBlocksCheckIn(items: readonly TodoItem[]): Set<string> {
  return new Set(
    items
      .filter(
        (i) => (i.kind === 'sign' && i.waiver.rule?.enforcement === 'block') || i.kind === 'form',
      )
      .map((i) => i.personId),
  );
}
