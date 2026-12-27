/**
 * "New person or family" inside another task (SPK-IAM-002): a customer who has no record yet is
 * added in place, and what was filled in around it stays. Shown only to roles that may add people.
 */
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { FamilyForm, type SavedFamily, type SavedPerson } from './FamilyForm';
import { CREATE_PERSON_ACTION } from './new-person';

export function NewFamilyInline({
  label = 'New person or family',
  title,
  existingAdult = null,
  onSaved,
}: {
  label?: string;
  title: string;
  existingAdult?: SavedPerson | null;
  onSaved: (family: SavedFamily) => void;
}) {
  const { online } = useApp();
  const permissions = usePermissions();
  const [open, setOpen] = useState(false);
  if (permissions.isPermitted(CREATE_PERSON_ACTION) !== true) return null;
  if (!open) {
    return (
      <div>
        <Button variant="secondary" disabled={!online} onClick={() => setOpen(true)}>
          {label}
        </Button>
      </div>
    );
  }
  return (
    <section className="possible-matches" aria-label={title}>
      <h4>{title}</h4>
      <FamilyForm
        existingAdult={existingAdult}
        startWithChild={existingAdult !== null}
        onSaved={(family) => {
          setOpen(false);
          onSaved(family);
        }}
        onCancel={() => setOpen(false)}
      />
    </section>
  );
}
