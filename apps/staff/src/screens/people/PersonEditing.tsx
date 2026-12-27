/**
 * Correcting a person's record at the desk (SCR-S-20; SPK-IAM-001, SPK-IAM-002, §4.9, §4.14).
 *
 * - "Edit details" (`PATCH /v1/people/{id}`, `identity.update_person`): only the fields staff
 *   changed are sent, with the revision they were read at and the reason; a record changed in the
 *   meantime is reloaded: the typed values stay, and a field staff did not touch takes the new
 *   value, so nobody's correction is put back. A child's family name and date of birth are
 *   kept and not shown, so their fields start empty and are sent only when filled in.
 * - "Add phone or email" and "Confirmed with the customer" (`POST /v1/people/{id}/contact-points`,
 *   `identity.add_contact_point`): a contact confirmed in person becomes verified, with how it was
 *   confirmed kept in the audit record.
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import {
  adultProblems,
  childProblems,
  CONFIRMED_REASON,
  contactProblem,
  EMPTY_ADULT,
  localDate,
  phoneForRecord,
  type ContactKind,
  type Problems,
} from '../../features/people/new-person';
import { useApp, useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, fieldErrorsOf } from '../../ui/CommandFeedback';
import { CheckboxField, SelectField, TextField } from '../../ui/FormFields';

type PersonDetail = Schema<'PersonDetail'>;
type ContactPoint = PersonDetail['contactPoints'][number];

const PERSON_KEY = ['api', '/people/{id}'] as const;
const NAMES_KEY = ['api', '/person-names'] as const;
export const UPDATE_PERSON_ACTION = 'identity.update_person';
export const ADD_CONTACT_ACTION = 'identity.add_contact_point';

const KIND_WORDS: Record<ContactKind, string> = { phone: 'phone number', email: 'email address' };

interface Details {
  givenName: string;
  familyName: string;
  dateOfBirth: string;
}

/** What a field starts from: for a child, only what the screen may show (§4.14). */
function detailsOf(person: PersonDetail): Details {
  return person.kind === 'child'
    ? { givenName: person.givenName, familyName: '', dateOfBirth: '' }
    : {
        givenName: person.givenName,
        familyName: person.familyName,
        dateOfBirth: person.dateOfBirth ?? '',
      };
}

const FIELDS = ['givenName', 'familyName', 'dateOfBirth'] as const;

/** The draft on a record that was read again: only what was typed differs from the record. */
function rebased(draft: Details, from: Details, to: Details): Details {
  const next = { ...draft };
  for (const field of FIELDS) if (draft[field] === from[field]) next[field] = to[field];
  return next;
}

function changesOf(person: PersonDetail, draft: Details): Partial<Details> {
  const from = detailsOf(person);
  const changes: Partial<Details> = {};
  for (const field of FIELDS) {
    const value = draft[field].trim();
    if (value !== '' && value !== from[field]) changes[field] = value;
  }
  return changes;
}

function problemsOf(person: PersonDetail, draft: Details, today: string): Problems {
  const child = person.kind === 'child';
  // An empty family name or date of a child means "as it is on the record".
  const all = child
    ? childProblems(
        {
          key: 'edited',
          ...draft,
          familyName: draft.familyName || 'kept',
          dateOfBirth: draft.dateOfBirth || '2020-01-01',
        },
        today,
      )
    : adultProblems({ ...EMPTY_ADULT, ...draft, phone: '7025550100' }, today);
  if (draft.dateOfBirth && all['dateOfBirth']?.includes('instead')) {
    all['dateOfBirth'] = child
      ? 'This date makes them 18 or older, and this is a child’s record. Check the date.'
      : 'This date makes them under 18, and this is an adult’s record. Check the date.';
  }
  return all;
}

export function EditDetails({
  person,
  startOpen = false,
  onSaved,
}: {
  person: PersonDetail;
  startOpen?: boolean;
  onSaved: (message: string | null) => void;
}) {
  const { online } = useApp();
  const now = useNow();
  const queryClient = useQueryClient();
  const permissions = usePermissions();
  const child = person.kind === 'child';
  const [open, setOpen] = useState(startOpen);
  const [draft, setDraft] = useState<Details>(() => detailsOf(person));
  const [read, setRead] = useState(person);
  if (read.id !== person.id || read.revision !== person.revision) {
    setRead(person);
    setDraft(rebased(draft, detailsOf(read), detailsOf(person)));
  }
  const [reason, setReason] = useState('');
  const [attempted, setAttempted] = useState(false);
  const update = useApiCommand('patch', '/people/{id}', { invalidate: [PERSON_KEY, NAMES_KEY] });
  if (permissions.isPermitted(UPDATE_PERSON_ACTION) !== true || person.status === 'merged') {
    return null;
  }
  if (!open) {
    return (
      <Button
        variant="secondary"
        disabled={!online}
        onClick={() => {
          setDraft(detailsOf(person));
          setReason('');
          setAttempted(false);
          onSaved(null);
          setOpen(true);
        }}
      >
        Edit details
      </Button>
    );
  }
  const problems = problemsOf(person, draft, localDate(now));
  const changes = changesOf(person, draft);
  const unchanged = Object.keys(changes).length === 0;
  if (!reason.trim()) problems['reason'] = 'Say why, for example "misspelled when it was entered".';
  const server = fieldErrorsOf(update.error);
  const shown = (field: string) => (attempted ? problems[field] : undefined) ?? server[field];
  const submit = () => {
    setAttempted(true);
    if (unchanged || Object.keys(problems).length > 0) return;
    void update
      .submit({
        path: { id: person.id },
        body: { ...changes, reason: reason.trim(), expectedRevision: person.revision },
      })
      .then(() => {
        setOpen(false);
        onSaved('Details saved.');
      })
      .catch(() => undefined);
  };
  const kept = 'On the record, not shown here. Fill it in only to change it.';
  return (
    <form
      noValidate
      className="form"
      aria-label="Edit details"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="First name"
        required
        value={draft.givenName}
        onChange={(givenName) => setDraft({ ...draft, givenName })}
        error={shown('givenName')}
      />
      <TextField
        label="Last name"
        required={!child}
        hint={child ? kept : undefined}
        value={draft.familyName}
        onChange={(familyName) => setDraft({ ...draft, familyName })}
        error={shown('familyName')}
      />
      <TextField
        label="Date of birth"
        type="date"
        hint={child ? kept : undefined}
        value={draft.dateOfBirth}
        onChange={(dateOfBirth) => setDraft({ ...draft, dateOfBirth })}
        error={shown('dateOfBirth')}
      />
      <TextField
        label="Why it is changed"
        required
        hint="Kept with the change in the record’s history."
        value={reason}
        onChange={setReason}
        error={shown('reason')}
      />
      {attempted && unchanged ? (
        <p className="error-text" role="alert">
          Nothing is changed yet.
        </p>
      ) : null}
      <div className="actions-row">
        <Button type="submit" busy={update.isProcessing} disabled={!online || update.isProcessing}>
          Save details
        </Button>
        <Button
          variant="secondary"
          disabled={update.isProcessing}
          onClick={() => {
            update.reset();
            setOpen(false);
          }}
        >
          Cancel
        </Button>
      </div>
      <CommandError
        error={update.error}
        onRetry={submit}
        onReload={() => {
          update.reset();
          void queryClient.invalidateQueries({ queryKey: PERSON_KEY });
        }}
      />
    </form>
  );
}

export function AddContact({
  person,
  onSaved,
}: {
  person: PersonDetail;
  onSaved: (message: string | null) => void;
}) {
  const { online } = useApp();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<ContactKind>('phone');
  const [value, setValue] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [main, setMain] = useState(true);
  const [attempted, setAttempted] = useState(false);
  const add = useApiCommand('post', '/people/{id}/contact-points', { invalidate: [PERSON_KEY] });
  if (permissions.isPermitted(ADD_CONTACT_ACTION) !== true || person.status === 'merged') {
    return null;
  }
  if (!open) {
    return (
      <div>
        <Button
          variant="secondary"
          disabled={!online}
          onClick={() => {
            setValue('');
            setConfirmed(false);
            setMain(true);
            setAttempted(false);
            onSaved(null);
            setOpen(true);
          }}
        >
          Add phone or email
        </Button>
      </div>
    );
  }
  const problem = contactProblem(kind, value);
  const submit = () => {
    setAttempted(true);
    if (problem) return;
    void add
      .submit({
        path: { id: person.id },
        body: {
          kind,
          value: kind === 'phone' ? phoneForRecord(value) : value.trim(),
          isPrimary: main,
          verified: confirmed,
          ...(confirmed ? { reason: CONFIRMED_REASON } : {}),
        },
      })
      .then(() => {
        setOpen(false);
        onSaved(`The ${KIND_WORDS[kind]} is saved.`);
      })
      .catch(() => undefined);
  };
  return (
    <form
      noValidate
      className="form"
      aria-label="Add phone or email"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <SelectField
        label="Kind of contact"
        options={[
          { value: 'phone', label: 'phone number' },
          { value: 'email', label: 'email address' },
        ]}
        value={kind}
        onChange={(next) => setKind(next as ContactKind)}
      />
      <TextField
        label={kind === 'phone' ? 'Phone number' : 'Email address'}
        type={kind === 'phone' ? 'tel' : 'email'}
        required
        value={value}
        onChange={(next) => {
          setValue(next);
          setConfirmed(false);
        }}
        error={(attempted ? problem : null) ?? fieldErrorsOf(add.error)['value']}
      />
      <CheckboxField
        label={`Use this as their main ${KIND_WORDS[kind]}`}
        checked={main}
        onChange={setMain}
      />
      <CheckboxField
        label="Confirmed with the customer in person"
        hint="Tick it only after you checked it with them, for example by calling the number."
        checked={confirmed}
        onChange={setConfirmed}
      />
      <div className="actions-row">
        <Button type="submit" busy={add.isProcessing} disabled={!online || add.isProcessing}>
          Save contact
        </Button>
        <Button
          variant="secondary"
          disabled={add.isProcessing}
          onClick={() => {
            add.reset();
            setOpen(false);
          }}
        >
          Cancel
        </Button>
      </div>
      <CommandError error={add.error} onRetry={submit} />
    </form>
  );
}

/** Marks a contact already on the record as confirmed with the customer in person. */
export function ConfirmContact({
  person,
  contact,
  onSaved,
}: {
  person: PersonDetail;
  contact: ContactPoint;
  onSaved: (message: string | null) => void;
}) {
  const { online } = useApp();
  const permissions = usePermissions();
  const [asking, setAsking] = useState(false);
  const confirm = useApiCommand('post', '/people/{id}/contact-points', {
    invalidate: [PERSON_KEY],
  });
  if (contact.verifiedAt || permissions.isPermitted(ADD_CONTACT_ACTION) !== true) return null;
  const label = `${contact.kind} ${contact.value}`;
  if (!asking) {
    return (
      <div>
        <Button
          variant="secondary"
          disabled={!online}
          aria-label={`Confirmed with the customer: ${label}`}
          onClick={() => setAsking(true)}
        >
          Confirmed with the customer
        </Button>
      </div>
    );
  }
  const submit = () => {
    onSaved(null);
    void confirm
      .submit({
        path: { id: person.id },
        body: {
          kind: contact.kind,
          value: contact.value,
          isPrimary: contact.isPrimary,
          verified: true,
          reason: CONFIRMED_REASON,
        },
      })
      .then(() => onSaved(`Recorded as confirmed: ${contact.value}.`))
      .catch(() => undefined);
  };
  return (
    <div className="form" role="group" aria-label={`Confirm ${label}`}>
      <p className="caption">
        Record this only after you checked it with them in person, for example by calling the
        number. Invitations and codes for this contact then work for them.
      </p>
      <div className="actions-row">
        <Button
          busy={confirm.isProcessing}
          disabled={!online || confirm.isProcessing}
          onClick={submit}
        >
          Record as confirmed
        </Button>
        <Button
          variant="secondary"
          disabled={confirm.isProcessing}
          onClick={() => {
            confirm.reset();
            setAsking(false);
          }}
        >
          Not yet
        </Button>
      </div>
      <CommandError error={confirm.error} onRetry={submit} />
    </div>
  );
}
