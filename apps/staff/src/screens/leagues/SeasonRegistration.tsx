/**
 * The offering a season's teams and players register through (SPK-COMP-003, SPK-READY-001,
 * SPK-REG-011). The season names it (`registrationOfferingRef`); game readiness then checks every
 * rostered player against the forms and waivers that offering requires. Staff choose it from the
 * programs, never by typing a reference, when creating the season or later
 * (`PATCH /v1/seasons/{id}` with the season's revision).
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { keys, SuccessNote, useRefetch } from '../../features/competition/feedback';
import { PUBLICATION_STATE } from '../../features/registration-finance/labels';
import { OfferingPicker } from '../../features/registration-finance/OfferingPicker';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';

type Season = Schema<'Season'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What players must sign, from the offering's required waivers and forms. */
function RequiredToPlay({ offering }: { offering: Schema<'Offering'> }) {
  const waiversOn = usePermissions().isCapabilityEnabled('liability_waivers') === true;
  const required = useApiQuery({
    path: '/offerings/{id}/required-waivers',
    request: { path: { id: offering.id } },
    enabled: waiversOn,
  });
  const waivers = required.data?.waivers ?? [];
  const forms = offering.requiredFormPolicyVersionIds.length;
  return (
    <>
      {waiversOn && required.data ? (
        waivers.length > 0 ? (
          <ul className="list" aria-label="Waivers players sign">
            {waivers.map((w) => (
              <li key={w.policyKey}>
                <div className="row-text">
                  <span className="row-title">{w.currentVersion?.title ?? w.policyKey}</span>
                  <span className="caption">
                    {w.enforcement === 'block'
                      ? 'A player without it is not cleared to play.'
                      : 'A missing one shows as a warning before each game.'}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p>No waiver is required for this season.</p>
        )
      ) : null}
      {waiversOn && required.error && !required.data ? (
        <p className="caption">The required waivers could not be read.</p>
      ) : null}
      {forms > 0 ? (
        <p className="caption">
          {forms === 1 ? 'One form is' : `${forms} forms are`} also required before each game.
        </p>
      ) : null}
      <Link to={`/programs/offerings/${offering.id}`}>Change what {offering.name} requires</Link>
    </>
  );
}

export function SeasonRegistrationCard({ season }: { season: Season }) {
  const ref = season.registrationOfferingRef ?? null;
  const known = ref !== null && UUID.test(ref);
  const offering = useApiQuery({
    path: '/offerings/{id}',
    request: { path: { id: ref ?? '' } },
    enabled: known,
  });
  const update = useApiCommand('patch', '/seasons/{id}', {
    invalidate: keys('/seasons', '/seasons/{id}'),
  });
  const reload = useRefetch(['/seasons/{id}']);
  const [choosing, setChoosing] = useState(false);
  const [chosen, setChosen] = useState('');
  const save = () => {
    void update
      .submit({
        path: { id: season.id },
        body: { expectedRevision: season.revision, registrationOfferingRef: chosen },
      })
      .then(() => {
        setChoosing(false);
        setChosen('');
      })
      .catch(() => undefined);
  };
  const mayChange =
    usePermissions().isPermitted('competition.manage_competitions') === true &&
    season.status !== 'archived';
  return (
    <section className="card" aria-labelledby="season-registration-title">
      <h3 id="season-registration-title">Registration and waivers</h3>
      {ref === null ? (
        <p>
          No registration offering is chosen. Until one is, no waiver or form is checked for the
          players of this season.
        </p>
      ) : offering.data ? (
        <>
          <p>
            Teams and players register through{' '}
            <Link to={`/programs/offerings/${offering.data.id}`}>{offering.data.name}</Link>.{' '}
            <StatusBadge {...PUBLICATION_STATE[offering.data.publicationState]} />
          </p>
          <RequiredToPlay offering={offering.data} />
        </>
      ) : !known || offering.error ? (
        <p role="note">
          The chosen registration offering could not be found, so what its players must sign cannot
          be checked. Choose it again.
        </p>
      ) : (
        <p className="caption">Loading the registration offering…</p>
      )}
      {!mayChange ? null : choosing ? (
        <form
          className="form"
          noValidate
          aria-label="Choose the registration offering"
          onSubmit={(event) => {
            event.preventDefault();
            if (chosen) save();
          }}
        >
          <OfferingPicker label="Registration" value={chosen} onChange={setChosen} />
          <div className="actions">
            <CommandButton type="submit" busy={update.isProcessing} disabled={chosen === ''}>
              Use this offering
            </CommandButton>
            <Button variant="secondary" onClick={() => setChoosing(false)}>
              Close
            </Button>
          </div>
          <CommandError
            error={update.error}
            onRetry={save}
            onReload={() => {
              update.reset();
              reload();
            }}
          />
        </form>
      ) : (
        <div className="actions">
          <Button
            variant="secondary"
            onClick={() => {
              update.reset();
              setChoosing(true);
            }}
          >
            {ref === null ? 'Choose the offering' : 'Choose another offering'}
          </Button>
        </div>
      )}
      {!choosing && update.status === 'success' ? (
        <SuccessNote>Registration offering saved</SuccessNote>
      ) : null}
    </section>
  );
}
