/**
 * Forms an activity asks for after the family registered (tour issue 4-1; SPK-REG-009,
 * SPK-REG-011, SPK-ENTRY-004).
 *
 * Two different things are signed in the app, and the desk's arrival check holds a child for
 * either:
 * - a **waiver** (`GET /v1/people/{id}/waivers`) is accepted once per person and counts for every
 *   activity that requires it (accepting it while registering for a camp clears a class too);
 * - a **required form** is a policy version one activity asks for (`requiredFormPolicyVersionIds`
 *   on the offering): it is that activity's own, and an activity may start asking for one after
 *   the family registered. A missing one always holds the child at check-in.
 *
 * So the app reads, for each person the account may complete forms for, the forms their coming
 * activities ask for (the family calendar's offerings, `GET /v1/offerings/{id}`) against their
 * signed forms (`GET /v1/acknowledgments?subjectPersonId=`), and asks for each one missing, named
 * with its activity. The API decides at check-in; nothing here is a rule of its own.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { useFormsStatus } from '../registration/forms';
import { useApiReads, useOfferings, useSignedIn } from '../today/queries';
import { holds, type HouseholdPerson } from './household';

type FamilyCalendarItem = Schema<'FamilyCalendarItem'>;

/** A required form one person has not signed, for an activity they are coming to. */
export interface ActivityForm {
  personId: string;
  offeringId: string;
  /** The activity's name ("Junior Skills"). */
  offeringName: string;
  policyVersionId: string;
  /** The form's title ("Liability waiver"); null until its version is read. */
  title: string | null;
  /** When the first coming session of that activity starts (ISO). */
  start: string;
}

/**
 * The missing forms (pure, for tests): for each coming calendar item (not ended) of a person the
 * account may sign for, each form its offering requires that the person has no active signature
 * of. A person whose signatures are not read yet (`signed` answers null) is left out: never
 * guessed. One row per person and form, at the earliest of its activities.
 */
export function missingActivityForms(input: {
  items: readonly FamilyCalendarItem[];
  offerings: ReadonlyMap<string, Pick<Schema<'Offering'>, 'name' | 'requiredFormPolicyVersionIds'>>;
  /** Whether the person signed the version; null while their signatures are unknown. */
  signed: (personId: string, policyVersionId: string) => boolean | null;
  signers: ReadonlySet<string>;
  titles?: ReadonlyMap<string, string>;
  now: Date;
}): ActivityForm[] {
  const out = new Map<string, ActivityForm>();
  const coming = [...input.items]
    .filter(
      (i) =>
        i.status !== 'canceled' &&
        Date.parse(i.end) > input.now.getTime() &&
        input.signers.has(i.personId),
    )
    .sort((a, b) => a.start.localeCompare(b.start));
  for (const item of coming) {
    const offering = input.offerings.get(item.offeringId);
    if (!offering) continue;
    for (const policyVersionId of offering.requiredFormPolicyVersionIds) {
      const key = `${item.personId}:${policyVersionId}`;
      if (out.has(key) || input.signed(item.personId, policyVersionId) !== false) continue;
      out.set(key, {
        personId: item.personId,
        offeringId: item.offeringId,
        offeringName: offering.name,
        policyVersionId,
        title: input.titles?.get(policyVersionId) ?? null,
        start: item.start,
      });
    }
  }
  return [...out.values()];
}

/** The people whose missing form keeps them from checking in (a required form always does). */
export function formsBlockCheckIn(forms: readonly ActivityForm[]): Set<string> {
  return new Set(forms.map((f) => f.personId));
}

/** The missing activity forms of the household, from the calendar items the caller has read. */
export function useActivityForms(
  people: readonly HouseholdPerson[],
  items: readonly FamilyCalendarItem[],
  now: Date,
): { forms: ActivityForm[]; refetch: () => void } {
  const signedIn = useSignedIn();
  const signers = useMemo(
    () => new Set(people.filter((p) => holds(p, 'complete_forms')).map((p) => p.id)),
    [people],
  );
  const mine = items.filter((i) => signers.has(i.personId) && Date.parse(i.end) > now.getTime());
  const offerings = useOfferings(mine.map((i) => i.offeringId));
  const requirements = mine.flatMap((i) => {
    const ids = offerings.get(i.offeringId)?.requiredFormPolicyVersionIds ?? [];
    return ids.length > 0 ? [{ participantPersonId: i.personId, policyVersionIds: ids }] : [];
  });
  const status = useFormsStatus(requirements, signedIn);
  const versionKey = [...new Set(requirements.flatMap((r) => r.policyVersionIds))].sort().join('|');
  const versionIds = useMemo(() => (versionKey ? versionKey.split('|') : []), [versionKey]);
  const versionRequests = useMemo(() => versionIds.map((id) => ({ path: { id } })), [versionIds]);
  const versions = useApiReads('/policy-versions/{id}', versionRequests, signedIn);
  const titles = new Map<string, string>();
  versions.forEach((v, index) => {
    const id = versionIds[index];
    if (id && v.data) titles.set(id, v.data.title);
  });
  const forms = missingActivityForms({
    items: mine,
    offerings,
    signed: (personId, policyVersionId) =>
      status.known(personId) ? status.acknowledgment(personId, policyVersionId) !== null : null,
    signers,
    titles,
    now,
  });
  return { forms, refetch: status.refetch };
}
