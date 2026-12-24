/**
 * SCR-S-20 New person or family (SPK-IAM-001, SPK-IAM-002, SPK-IAM-003, §4.14): a walk-in customer
 * added at the desk, with their children, what they may do for them and their household, then a
 * claim code so the record becomes theirs in the customer app. What another screen already knows
 * (a search term, an adult who has a record) comes in the router's memory, never in the address.
 */
import { useState } from 'react';
import { Link, useLocation } from 'react-router';
import { GiveClaimCode } from '../../features/people/ClaimCode';
import { FamilyForm, type SavedFamily, type SavedPerson } from '../../features/people/FamilyForm';
import { draftFromSearch } from '../../features/people/new-person';
import { PeopleNav } from '../../features/people/PeopleNav';
import { Avatar } from '../../features/grow/Grow';
import { Button } from '../../ui/Button';
import { PageHeader } from '../../ui/Page';
import { StatusBadge } from '../../ui/StatusBadge';
import './people.css';

/** What the screen may be opened with (`navigate('/people/new', { state })`). */
export interface NewPersonState {
  search?: string;
  adult?: SavedPerson;
}

function stateOf(value: unknown): NewPersonState {
  if (!value || typeof value !== 'object') return {};
  const { search, adult } = value as { search?: unknown; adult?: unknown };
  const known = adult as SavedPerson | undefined;
  return {
    ...(typeof search === 'string' ? { search } : {}),
    ...(known && typeof known.id === 'string' && typeof known.name === 'string'
      ? { adult: { id: known.id, name: known.name } }
      : {}),
  };
}

function Saved({ family, onAnother }: { family: SavedFamily; onAnother: () => void }) {
  return (
    <section className="card" aria-labelledby="family-saved-title" data-testid="family-saved">
      <h3 id="family-saved-title">
        {family.children.length > 0 ? 'Family saved' : 'Record saved'}
      </h3>
      <div role="status">
        <StatusBadge
          tone="success"
          label={
            family.children.length === 0
              ? `${family.adult.name} has a record.`
              : `${family.adult.name} and ${family.children.length === 1 ? '1 child' : `${family.children.length} children`} have records.`
          }
        />
      </div>
      <ul className="list person-results" aria-label="Saved records">
        {[family.adult, ...family.children].map((person) => (
          <li key={person.id}>
            <Avatar name={person.name} seed={person.id} />
            <div className="row-text">
              <Link className="row-title" to={`/people/${person.id}`}>
                {person.name}
              </Link>
            </div>
          </li>
        ))}
      </ul>
      {family.adultIsNew ? <GiveClaimCode person={{ ...family.adult, kind: 'adult' }} /> : null}
      <div className="actions-row">
        <Link className="button button-primary" to="/registrations/assisted" state={{ family }}>
          Register them
        </Link>
        <Button variant="secondary" onClick={onAnother}>
          Add another family
        </Button>
      </div>
    </section>
  );
}

export function NewPersonScreen() {
  const location = useLocation();
  const [start, setStart] = useState<NewPersonState>(() => stateOf(location.state));
  const [round, setRound] = useState(0);
  const [saved, setSaved] = useState<SavedFamily | null>(null);
  return (
    <section aria-labelledby="new-person-title" className="grow">
      <PageHeader
        eyebrow="Grow · People and families"
        title={start.adult ? 'Add children' : 'New person or family'}
        titleId="new-person-title"
        intro="Add a customer who is at the desk or on the phone, with the children they are responsible for."
      />
      <PeopleNav />
      {saved ? (
        <Saved
          family={saved}
          onAnother={() => {
            setSaved(null);
            setStart({});
            setRound((n) => n + 1);
          }}
        />
      ) : (
        <section className="card" aria-label="Details">
          <FamilyForm
            key={round}
            initial={start.search ? draftFromSearch(start.search) : undefined}
            existingAdult={start.adult ?? null}
            startWithChild={start.adult !== undefined}
            onSaved={setSaved}
          />
        </section>
      )}
    </section>
  );
}
