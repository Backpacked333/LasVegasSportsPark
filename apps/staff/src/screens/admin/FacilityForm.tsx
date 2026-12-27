/**
 * SCR-S-47 correcting a facility's name and street address (`PATCH /v1/facilities/{id}`,
 * `core.manage_facility`; §4.3, §4.9): shown only to a system administrator, sent with the
 * facility's revision and a reason. Customers find the park by this address: the directions link
 * searches for it, or for the name while there is none.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandFeedback';
import { TextField } from '../../ui/FormFields';

type Facility = Schema<'AdminFacilitySettings'>;

/** The address as people read it, in its stored order. */
export function addressLines(address: Facility['address']): string[] {
  return Object.values(address ?? {}).filter(
    (line): line is string => typeof line === 'string' && line.trim() !== '',
  );
}

export function FacilityForm({ facility }: { facility: Facility }) {
  const { online } = useApp();
  const permitted = usePermissions().isPermitted('core.manage_facility', facility.id) === true;
  const stored = addressLines(facility.address);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(facility.name);
  const [street, setStreet] = useState(stored[0] ?? '');
  const [city, setCity] = useState(stored[1] ?? '');
  const [extra, setExtra] = useState(stored.slice(2).join(', '));
  const [reason, setReason] = useState('');
  const save = useApiCommand('patch', '/facilities/{id}', {
    invalidate: [
      ['api', '/admin/settings'],
      ['api', '/facilities'],
      ['api', '/facilities/{id}'],
    ],
  });
  if (!permitted) return null;
  if (!open) {
    return (
      <Button
        variant="secondary"
        aria-label={`Change the name or address of ${facility.name}`}
        onClick={() => setOpen(true)}
      >
        Change name or address
      </Button>
    );
  }
  const lines = [street, city, extra].map((line) => line.trim()).filter((line) => line !== '');
  const changed = name.trim() !== facility.name || lines.join('\n') !== stored.join('\n');
  const valid = name.trim() !== '' && reason.trim() !== '' && changed;
  return (
    <form
      className="form"
      aria-label={`Name and address of ${facility.name}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (!valid || !online) return;
        save
          .submit({
            path: { id: facility.id },
            body: {
              name: name.trim(),
              addressLines: lines,
              expectedRevision: facility.revision,
              reason: reason.trim(),
            },
          })
          .then(() => setOpen(false))
          .catch(() => undefined);
      }}
    >
      <TextField label="Name" required value={name} onChange={setName} />
      <TextField label="Street" value={street} onChange={setStreet} />
      <TextField label="City, state and ZIP code" value={city} onChange={setCity} />
      <TextField label="Other address details" value={extra} onChange={setExtra} />
      <TextField label="Reason" required value={reason} onChange={setReason} />
      <div className="actions-row">
        <Button type="submit" disabled={!valid || !online} busy={save.isProcessing}>
          Save
        </Button>
        <Button variant="secondary" onClick={() => setOpen(false)}>
          Close without saving
        </Button>
      </div>
      <CommandError
        error={save.error}
        onRetry={() => void save.resend().catch(() => undefined)}
        onReload={() => {
          save.reset();
          void save.reread().catch(() => undefined);
        }}
      />
    </form>
  );
}
