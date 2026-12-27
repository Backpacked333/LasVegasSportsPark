/**
 * Who to phone about a child when no parent answers, on the person record (SPK-IAM-001, §4.14):
 * up to two people, the first one first. The family keeps the list in the app; the desk corrects it
 * for a family at the counter, which is what "No emergency contact" on the arrival desk asks for.
 *
 * `GET /v1/people/{id}/emergency-contacts` is protected and every staff read is recorded in the
 * audit log. `PUT` replaces the whole list under its revision, so a change the family made in the
 * meantime is shown and never overwritten.
 */
import { presentationForError, type Schema } from '@sportspark/api-client';
import { useState, type FormEvent } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, CommandSuccess } from '../../ui/CommandFeedback';
import { TextField } from '../../ui/FormFields';
import { Icon } from '../../ui/Icon';
import { StatusBadge } from '../../ui/StatusBadge';

type Contacts = Schema<'EmergencyContacts'>;
interface Draft {
  name: string;
  phone: string;
  relationship: string;
}

export const EMERGENCY_CONTACTS_KEY = ['api', '/people/{id}/emergency-contacts'] as const;
const READ = 'identity.read_emergency_contacts';
const MANAGE = 'identity.manage_emergency_contacts';
const LIMIT = 2;
const EMPTY: Draft = { name: '', phone: '', relationship: '' };

const isBlank = (d: Draft) => `${d.name}${d.phone}${d.relationship}`.trim() === '';

function problemsOf(d: Draft): Partial<Draft> {
  if (isBlank(d)) return {};
  const digits = d.phone.replace(/\D/g, '').length;
  const phoneOk = /^\+?[0-9 ().-]+$/.test(d.phone.trim()) && digits >= 7 && digits <= 20;
  return {
    ...(d.name.trim() ? {} : { name: 'Enter their name.' }),
    ...(phoneOk ? {} : { phone: 'Enter a phone number staff can call.' }),
    ...(d.relationship.trim() ? {} : { relationship: 'Say who they are to the child.' }),
  };
}

function EditContacts({ list, onDone }: { list: Contacts; onDone: (message: string) => void }) {
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    Array.from({ length: LIMIT }, (_, i) => {
      const saved = list.contacts[i];
      return saved
        ? { name: saved.name, phone: saved.phone, relationship: saved.relationship }
        : EMPTY;
    }),
  );
  const [checked, setChecked] = useState(false);
  const save = useApiCommand('put', '/people/{id}/emergency-contacts', {
    invalidate: [EMERGENCY_CONTACTS_KEY],
  });
  const problems = drafts.map(problemsOf);
  const filled = drafts.filter((d) => !isBlank(d));
  const nothing = filled.length === 0 && list.contacts.length === 0;
  const change = (index: number, part: Partial<Draft>) =>
    setDrafts((all) => all.map((d, i) => (i === index ? { ...d, ...part } : d)));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setChecked(true);
    if (nothing || problems.some((p) => Object.keys(p).length > 0)) return;
    void save
      .submit({
        path: { id: list.personId },
        body: {
          expectedRevision: list.revision,
          contacts: filled.map((d) => ({
            name: d.name.trim(),
            phone: d.phone.trim(),
            relationship: d.relationship.trim(),
          })),
        },
      })
      .then(() =>
        onDone(filled.length === 0 ? 'Emergency contacts removed.' : 'Emergency contacts saved.'),
      )
      .catch(() => undefined);
  };
  return (
    <form className="form care-add" onSubmit={submit} aria-label="Change the emergency contacts">
      {drafts.map((draft, index) => (
        <fieldset className="ops-fieldset" key={index}>
          <legend>{index === 0 ? 'Call first' : 'Call second (optional)'}</legend>
          <TextField
            label="Name"
            value={draft.name}
            onChange={(name) => change(index, { name })}
            error={checked ? problems[index]?.name : undefined}
          />
          <TextField
            label="Phone"
            type="tel"
            value={draft.phone}
            onChange={(phone) => change(index, { phone })}
            error={checked ? problems[index]?.phone : undefined}
          />
          <TextField
            label="Who they are to the child"
            value={draft.relationship}
            onChange={(relationship) => change(index, { relationship })}
            hint="For example aunt, grandfather or neighbor."
            error={checked ? problems[index]?.relationship : undefined}
          />
        </fieldset>
      ))}
      <p className="caption">
        Clear a person&rsquo;s fields to remove them. They need no account, and being on this list
        gives them no access to the child&rsquo;s record.
      </p>
      <div className="actions-row">
        <Button type="submit" busy={save.isProcessing} disabled={nothing}>
          Save
        </Button>
        <Button variant="secondary" disabled={save.isProcessing} onClick={() => onDone('')}>
          Cancel
        </Button>
      </div>
      <CommandError error={save.error} onRetry={() => save.resend()} />
    </form>
  );
}

export function EmergencyContactsCard({ personId, merged }: { personId: string; merged: boolean }) {
  const { online } = useApp();
  const permissions = usePermissions();
  const manageable = permissions.isPermitted(MANAGE) === true;
  const [editing, setEditing] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const contacts = useApiQuery({
    path: '/people/{id}/emergency-contacts',
    request: { path: { id: personId } },
    enabled: permissions.mayRead(READ),
  });
  const list = contacts.data;
  let body;
  if (permissions.isPermitted(READ) === false) {
    body = <p className="caption">Emergency contacts are not available to you.</p>;
  } else if (!list) {
    body = (
      <p className="caption">
        {contacts.error
          ? presentationForError(contacts.error) === 'unavailable'
            ? 'Emergency contacts are not available to you.'
            : `Emergency contacts could not load (${contacts.error.code}).`
          : online
            ? 'Loading emergency contacts…'
            : 'Emergency contacts need a connection.'}
      </p>
    );
  } else if (editing) {
    body = (
      <EditContacts
        key={list.revision}
        list={list}
        onDone={(message) => {
          setEditing(false);
          setOutcome(message || null);
        }}
      />
    );
  } else {
    body = (
      <>
        {list.contacts.length === 0 ? (
          <p className="caption">
            Nobody is on file. Ask the family who to phone when no parent answers.
          </p>
        ) : (
          <ul className="list" aria-label="Emergency contacts">
            {list.contacts.map((c) => (
              <li key={c.position}>
                <span className="row-text">
                  <span className="row-title">
                    <b>{c.name}</b>, {c.relationship}
                  </span>
                  <a href={`tel:${c.phone.replace(/[^+\d]/g, '')}`}>{c.phone}</a>
                </span>
              </li>
            ))}
          </ul>
        )}
        <p className="caption">Every view of these numbers is recorded in the audit log.</p>
        {manageable && online && !merged ? (
          <div className="actions-row">
            <Button
              variant="secondary"
              onClick={() => {
                setOutcome(null);
                setEditing(true);
              }}
            >
              {list.contacts.length === 0 ? 'Add an emergency contact' : 'Change'}
            </Button>
          </div>
        ) : null}
      </>
    );
  }
  return (
    <section className="card care-card" aria-labelledby="emergency-contacts-title">
      <div className="card-head">
        <h4 id="emergency-contacts-title">Emergency contacts</h4>
        <span className="care-protected">
          <Icon name="lock" size={16} />
          <StatusBadge tone="info" label="Protected" />
        </span>
      </div>
      <div className="card-body">
        {body}
        <CommandSuccess message={outcome} />
      </div>
    </section>
  );
}
