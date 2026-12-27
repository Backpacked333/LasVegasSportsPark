/**
 * Who to phone about a child on the activity day (SPK-ENTRY-004, SPK-DISC-001, §4.10, §4.14): the
 * guardians and the emergency contacts of one participant, each with a "Call" link the phone opens.
 *
 * - `GET /v1/attendance/contacts` is read only when the list is open: the API answers the assigned
 *   coach and the desk, on the day of the activity only, and records every read in the audit log.
 *   Nothing is kept on the device: the answer is never written to storage.
 * - While staff check who collects a child (`supervised_pickup`), each guardian also says whether
 *   they may collect; while they do not, nothing here speaks of it.
 * - `FamilyCallLog` records what came of a call after an injury (`POST /v1/incidents/{id}/
 *   family-contact`): only an answered call says that the family knows.
 */
import type { Schema } from '@sportspark/api-client';
import { presentationForError } from '@sportspark/api-client';
import { useQueries } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { useIntentSend } from '../../api/useIntentSend';
import { useApi, useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { ErrorReference } from '../../ui/ErrorReference';
import { Icon } from '../../ui/Icon';
import { Skeleton } from '../../ui/Skeleton';
import { attendanceQuery, type ActivityRef } from './activity';
import { useSupervisedPickup } from './supervised-pickup';

type ParticipantContacts = Schema<'ParticipantContacts'>;
export type InjuryNotice = Schema<'InjuryNotice'>;

export interface PersonToCall {
  key: string;
  name: string;
  /** "Parent or guardian", an adult the family named, or what the family wrote ("Aunt"). */
  relation: string;
  phone: string | null;
  mayCollect: boolean | null;
}

/** Guardians first, then the emergency contacts, in the family's order. */
export function peopleToCall(contacts: ParticipantContacts): PersonToCall[] {
  return [
    ...contacts.guardians.map((g) => ({
      key: g.personId,
      name: g.displayName,
      // Another adult the family named to collect the child is not told what only a parent is.
      relation: g.isGuardian ? 'Parent or guardian' : 'Named by the family, not a parent',
      phone: g.phone,
      mayCollect: g.mayCollect,
    })),
    ...contacts.emergencyContacts.map((c, i) => ({
      key: `emergency-${i}`,
      name: c.name,
      relation: `${c.relationship}, emergency contact`,
      phone: c.phone,
      mayCollect: null,
    })),
  ];
}

export function useFamilyContacts(activity: ActivityRef | null, personId: string | null) {
  return useApiQuery({
    path: '/attendance/contacts',
    request: {
      query: {
        ...(activity ? attendanceQuery(activity) : { activityType: 'session', activityId: '' }),
        personId: personId ?? '',
      },
    },
    enabled: !!activity && !!personId,
    staleTime: 0,
  });
}

/** Participants one flags read may name (`ParticipantCareFlagsQuery`). */
const FLAGS_PER_READ = 60;

/**
 * The children among these participants, and whether each has an emergency contact on file: yes or
 * no, without names or numbers (`GET /v1/attendance/contact-flags`), so nothing is audited. Empty
 * for a role without the read and on any other day than the activity's.
 */
export function useEmergencyContactFlags(
  activity: ActivityRef | null,
  personIds: readonly string[],
): ReadonlyMap<string, boolean> {
  const api = useApi();
  const permissions = usePermissions();
  const { online } = useApp();
  const allowed =
    permissions.isPermitted('entry.read_participant_contacts') === true ||
    permissions.isPermitted('entry.read_assigned_participant_contacts') === true;
  const ids = useMemo(() => [...new Set(personIds)].sort(), [personIds]);
  const chunks: (ReturnType<typeof attendanceQuery> & { personIds: string[] })[] = [];
  if (allowed && activity) {
    for (let i = 0; i < ids.length; i += FLAGS_PER_READ) {
      chunks.push({ ...attendanceQuery(activity), personIds: ids.slice(i, i + FLAGS_PER_READ) });
    }
  }
  const reads = useQueries({
    queries: chunks.map((query) => ({
      queryKey: ['api', '/attendance/contact-flags', { query }],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        api.get('/attendance/contact-flags', { query, signal }),
      enabled: online,
      retry: false,
      staleTime: 60_000,
    })),
  });
  const stamp = reads.map((r) => r.dataUpdatedAt).join(',');
  return useMemo(
    () =>
      new Map(
        reads.flatMap((r) =>
          (r.data?.items ?? []).map((i) => [i.personId, i.hasEmergencyContact] as const),
        ),
      ),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reads is a fresh array each render
    [stamp],
  );
}

/** "Call family" on a child's row at the desk: the numbers are read when it is opened, not before. */
export function CallFamilyButton({
  activity,
  personId,
  name,
}: {
  activity: ActivityRef;
  personId: string;
  name: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-label={`Call family: ${name}`}
        onClick={() => setOpen((v) => !v)}
      >
        <Icon name="call" size={18} />
        Call family
      </Button>
      {open ? (
        <FamilyContactList activity={activity} personId={personId} name={name} atDesk />
      ) : null}
    </>
  );
}

/** The list of people to phone about one child. */
export function FamilyContactList({
  activity,
  personId,
  name,
  atDesk = false,
  onCalled,
}: {
  activity: ActivityRef;
  personId: string;
  /** How the child is named to this reader, for the list's label. */
  name: string;
  /** The desk reads this: it is not told to call itself. */
  atDesk?: boolean;
  /** After a call link was opened: the caller may ask what came of it. */
  onCalled?: (person: PersonToCall) => void;
}) {
  const pickup = useSupervisedPickup();
  const { online } = useApp();
  const contacts = useFamilyContacts(activity, personId);
  if (contacts.error) {
    const closed = presentationForError(contacts.error) === 'unavailable';
    return (
      <div className="family-contacts" role="alert">
        <p>
          {closed
            ? 'Phone numbers are shown on the day of the activity, to the coach of the session and the desk.'
            : 'The phone numbers could not load.'}{' '}
          {atDesk
            ? closed
              ? 'The family’s record has them on any day.'
              : 'Try again, or open the family’s record.'
            : 'Call the desk.'}
        </p>
        <ErrorReference error={contacts.error} />
      </div>
    );
  }
  if (!contacts.data) {
    // The read waits for a connection: say so instead of loading without an end.
    if (!online) {
      return (
        <div className="family-contacts" role="alert">
          <p>
            Phone numbers need a connection.{' '}
            {atDesk ? 'Use the printed day list.' : 'Call the desk.'}
          </p>
        </div>
      );
    }
    return <Skeleton height={96} radius={16} />;
  }
  const people = peopleToCall(contacts.data);
  return (
    <div className="family-contacts">
      {people.length === 0 ? (
        <p>
          No parent or emergency contact is on file for {name}.{atDesk ? '' : ' Call the desk.'}
        </p>
      ) : (
        <ul aria-label={`People to call for ${name}`}>
          {people.map((p) => (
            <li key={p.key}>
              <span className="family-contact-text">
                <b>{p.name}</b>
                <small>
                  {p.relation}
                  {pickup && p.mayCollect === true ? ' · may collect' : ''}
                  {pickup && p.mayCollect === false ? ' · may not collect' : ''}
                </small>
              </span>
              {p.phone ? (
                <a
                  className="button button-secondary"
                  href={`tel:${p.phone.replace(/[^+\d]/g, '')}`}
                  onClick={() => onCalled?.(p)}
                >
                  <Icon name="call" size={20} />
                  Call {p.name.split(' ')[0]}
                  <span className="family-contact-phone">{p.phone}</span>
                </a>
              ) : (
                <span className="caption">No phone number on file</span>
              )}
            </li>
          ))}
        </ul>
      )}
      {contacts.data.emergencyContacts.length === 0 && people.length > 0 ? (
        <p className="caption">No emergency contact on file.</p>
      ) : null}
      <p className="caption">
        <Icon name="lock" size={14} /> This view is recorded in the audit log.
      </p>
    </div>
  );
}

const CHANNEL_WORD = {
  in_app: 'In their app',
  push: 'Phone notification',
  email: 'Email',
  sms: 'Text message',
} as const;

/**
 * How far the message about an injury got, in words that never claim more than is known: a message
 * that arrived has not been read, and one that was not sent is said to be not sent.
 */
export function noticeLines(notice: Schema<'IncidentFamilyNotice'>): string[] {
  if (notice.state === 'preparing') return ['The message to the family is being sent.'];
  if (notice.state === 'none' || notice.channels.length === 0) {
    return ['No message reached the family. Phone them.'];
  }
  return notice.channels.map((c) => {
    const word = CHANNEL_WORD[c.channel];
    if (c.opened > 0) return `${word}: opened`;
    if (c.arrived > 0) return `${word}: delivered, not opened yet`;
    if (c.waiting > 0) return `${word}: on its way`;
    return `${word}: did not go through`;
  });
}

/** The message's state for the reporter or the desk (`GET /v1/incidents/{id}/family-notice`). */
export function FamilyNoticeState({ incidentId }: { incidentId: string }) {
  const notice = useApiQuery({
    path: '/incidents/{id}/family-notice',
    request: { path: { id: incidentId } },
    staleTime: 0,
    refetchInterval: 10_000,
  });
  if (notice.error) return <p className="caption">The state of the message could not load.</p>;
  if (!notice.data) return <Skeleton height={24} />;
  const lines = noticeLines(notice.data);
  return (
    <ul className="family-notice" aria-label="Message to the family">
      {lines.map((line) => (
        <li key={line}>{line}</li>
      ))}
    </ul>
  );
}

/**
 * What came of a call after an injury. The person called is taken from the list, or typed when the
 * call was made to somebody else. "No answer" is recorded too: the next caller sees it.
 */
export function FamilyCallLog({
  incidentId,
  called,
  onRecorded,
}: {
  incidentId: string;
  called: PersonToCall | null;
  onRecorded?: (notice: InjuryNotice) => void;
}) {
  const { online } = useApp();
  const { send } = useIntentSend([
    ['api', '/injury-notices'],
    ['api', '/injury-notices/{id}'],
    ['api', '/today'],
  ]);
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [last, setLast] = useState<{ name: string; answered: boolean } | null>(null);
  const name = called?.name ?? other.trim();
  const record = async (answered: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const notice = await send(
        `family-call|${incidentId}`,
        'post',
        '/incidents/{id}/family-contact',
        {
          path: { id: incidentId },
          body: {
            contactedName: name,
            ...(called ? { relationship: called.relation.slice(0, 60) } : {}),
            answered,
          },
        },
      );
      setLast({ name, answered });
      setOther('');
      onRecorded?.(notice);
    } catch {
      setError('The call was not saved. Try again.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="family-call-log" role="group" aria-label="What came of the call">
      {called ? (
        <p>
          You called <b>{called.name}</b>. Did they answer?
        </p>
      ) : (
        <label>
          Who did you phone?
          <input
            type="text"
            value={other}
            maxLength={120}
            autoComplete="off"
            onChange={(e) => setOther(e.target.value)}
          />
        </label>
      )}
      <div className="family-call-buttons">
        <button
          type="button"
          className="button button-primary"
          disabled={busy || !online || name === ''}
          onClick={() => void record(true)}
        >
          They answered
        </button>
        <button
          type="button"
          className="button button-secondary"
          disabled={busy || !online || name === ''}
          onClick={() => void record(false)}
        >
          No answer
        </button>
      </div>
      {!online ? <p className="caption">Saving the call needs a connection.</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {last ? (
        <p role="status">
          {last.answered
            ? `Saved: ${last.name} answered.`
            : `Saved: ${last.name} did not answer. Phone the next person.`}
        </p>
      ) : null}
    </div>
  );
}
