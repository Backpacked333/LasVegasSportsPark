/**
 * Looking for a record the park already has before a new one is made (SPK-IAM-007, SPK-IAM-002): the
 * same person entered twice splits their registrations, payments and forms. The search is the one
 * staff run by hand (`GET /v1/people?query`: contact and name), once per contact and name on the
 * form; staff open or use the record found, or say that it is somebody else.
 */
import type { ApiClient, Schema } from '@sportspark/api-client';
import { useEffect, useRef } from 'react';
import { Link } from 'react-router';
import { Button } from '../../ui/Button';
import { displayName } from './people';

export type PersonMatch = Schema<'PersonSearchResult'>;

const PER_SEARCH = 5;

/** Every record found for the terms, contact matches first, each once. */
export async function findMatches(
  api: ApiClient,
  terms: readonly string[],
  kind?: 'adult' | 'child',
): Promise<PersonMatch[]> {
  const pages = await Promise.all(
    terms.map((query) =>
      api.get('/people', { query: { query, limit: PER_SEARCH, ...(kind ? { kind } : {}) } }),
    ),
  );
  const found = new Map<string, PersonMatch>();
  for (const page of pages) {
    for (const person of page.items) {
      const known = found.get(person.id);
      if (!known || (known.matchedOn === 'name' && person.matchedOn === 'contact')) {
        found.set(person.id, person);
      }
    }
  }
  return [...found.values()].sort((a, b) =>
    a.matchedOn === b.matchedOn ? 0 : a.matchedOn === 'contact' ? -1 : 1,
  );
}

const SAME: Record<PersonMatch['matchedOn'], string> = {
  contact: 'same phone number or email address',
  name: 'same name',
};

export function PossibleMatches({
  matches,
  onUse,
  onNone,
  onBack,
}: {
  matches: readonly PersonMatch[];
  /** Offered for adults the caller can go on with; absent, the record can only be opened. */
  onUse?: (person: PersonMatch) => void;
  onNone: () => void;
  /** Back to the form, to correct what was typed. */
  onBack: () => void;
}) {
  // The question takes the place of the button that asked it: focus goes with it (SPK-UX-009).
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  return (
    <section
      className="possible-matches"
      aria-labelledby="possible-matches-title"
      data-testid="possible-matches"
    >
      <h4 id="possible-matches-title" ref={title} tabIndex={-1}>
        Is one of these the same person?
      </h4>
      <p>
        A second record splits their registrations and payments. Open a record to check it before
        you add a new one.
      </p>
      <ul className="list" aria-label="Records that may be the same person">
        {matches.map((person) => (
          <li key={person.id}>
            <div className="row-text">
              <Link className="row-title" to={`/people/${person.id}`} target="_blank">
                Open {displayName(person)}
              </Link>
              <span className="caption">
                {person.kind} · {SAME[person.matchedOn]}
              </span>
            </div>
            {onUse && person.kind === 'adult' && person.status === 'active' ? (
              <Button
                variant="secondary"
                aria-label={`Use the record of ${displayName(person)}`}
                onClick={() => onUse(person)}
              >
                Use this record
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <div className="actions-row">
        <Button onClick={onNone}>None of these: add a new record</Button>
        <Button variant="secondary" onClick={onBack}>
          Back to the form
        </Button>
      </div>
    </section>
  );
}
