/**
 * The household as the Who step and the activity page read it (handoff 1e, 3d): each person the
 * account may register, their age, the API's eligibility for the activity's registration intent,
 * and whether they already hold a place (`GET /v1/enrollments?participantPersonId=&offeringId=`).
 * Children first in their colour order, the account holder ("Me") last.
 */
import { useMemo } from 'react';
import { useApiReads } from '../today/queries';
import { useNow } from '../../providers/AppProviders';
import { todayIn } from '../../ui/DateStrip';
import { INTENT_HANDLING } from '../registration/intents';
import { useRegistrationOptions } from '../registration/options';
import { useParticipants } from '../registration/participants';
import { useApiRecords } from '../registration/queries';
import type { RegistrationIntent } from '../registration/format';
import { ageOn } from './fit';
import { holdsPlace, whoRow, type WhoRow } from './who';

export interface WhoPerson {
  personId: string;
  /** Given name ("Maya"); the account holder's own given name. */
  name: string;
  self: boolean;
  age: number | null;
  dateOfBirth: string | null;
}

/** An activity for adults only ("18 and over"): never a child's place, whatever its kind takes. */
export function adultsOnly(offering: { ageBand: { minAgeYears?: number } } | undefined): boolean {
  return (offering?.ageBand.minAgeYears ?? 0) >= 18;
}

/** The intents this flow registers with: the API's basket intents, without a child's for adults. */
export function basketIntentsOf(
  available: readonly RegistrationIntent[],
  forAdults = false,
): RegistrationIntent[] {
  return available.filter((i) => INTENT_HANDLING[i] === 'basket' && !(forAdults && i === 'youth'));
}

/** The intent this flow starts with: the first basket intent for the activity. */
export function basketIntentOf(
  available: readonly RegistrationIntent[],
  forAdults = false,
): RegistrationIntent | null {
  const intents = basketIntentsOf(available, forAdults);
  // A child's place first (the parent app registers children), then the API's order.
  return intents.includes('youth') ? 'youth' : (intents[0] ?? null);
}

export function useWho(
  offeringId: string,
  zone: string,
  enabled = true,
  /** The intent chosen on Who, when the activity takes more than one. */
  chosen: RegistrationIntent | null = null,
  /** The activity is for adults (`adultsOnly`): the account holder joins, not a child. */
  forAdults = false,
) {
  const { me, participants, namesLoading, namesError, retryNames } = useParticipants();
  const now = useNow();
  const today = todayIn(now, zone);
  const ids = useMemo(() => participants.map((p) => p.personId), [participants]);
  const ready = enabled && me.data !== undefined && !namesLoading && namesError === null;
  const options = useRegistrationOptions(offeringId, ids, ready);
  const records = useApiRecords('/people/{id}', ids, ready);
  const requests = useMemo(
    () =>
      ids.map((personId) => ({ query: { participantPersonId: personId, offeringId, limit: 5 } })),
    [ids, offeringId],
  );
  const enrollments = useApiReads('/enrollments', requests, ready);
  const intent = options.data
    ? chosen && options.data.availableIntents.includes(chosen)
      ? chosen
      : basketIntentOf(options.data.availableIntents, forAdults)
    : null;
  const people: WhoPerson[] = participants
    .map((p) => {
      const dob = records[p.personId]?.data?.dateOfBirth ?? null;
      return {
        personId: p.personId,
        name: p.self ? (me.data?.person?.givenName ?? 'You') : p.displayName,
        self: p.self,
        age: dob ? ageOn(dob, today) : null,
        dateOfBirth: dob,
      };
    })
    .sort((a, b) => Number(a.self) - Number(b.self));
  const rows: WhoRow[] = people.map((person) => {
    const index = ids.indexOf(person.personId);
    const held = (enrollments[index]?.data?.items ?? []).some(holdsPlace);
    return whoRow({
      personId: person.personId,
      name: person.name,
      age: person.age,
      dateOfBirth: person.dateOfBirth,
      options: options.data,
      intent,
      alreadyIn: held,
    });
  });
  return {
    me,
    people,
    rows,
    intent,
    options,
    loading:
      me.isPending || namesLoading || (ready && options.data === undefined && !options.error),
    namesError,
    retryNames,
  };
}
