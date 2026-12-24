/**
 * Adding a season to a competition and correcting one (SCR-S-08; SPK-COMP-001, SPK-COMP-002, §4.9):
 * the name, the rule-set version, the first and last day, the registration window and, for a new
 * season, the offering customers register through (an existing season chooses it on its own card,
 * `SeasonRegistration.tsx`). A correction sends only the fields that changed, with the season's
 * `expectedRevision`. The registration window is typed in the facility's time zone (SPK-SCHED-008,
 * `useSeasonClock`), or in the device's when no facility decides it; the hint names the zone. The
 * rule set can change only while the season is a draft, so the field is there only then. Moving a season on (open, start, complete) is not here: it is the season's own
 * command.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { keys, useRefetch } from '../../features/competition/feedback';
import { SelectField, TextField } from '../../features/competition/fields';
import { useSeasonClock } from '../../features/competition/facilities';
import { isoToZonedInput } from '../../features/competition/format';
import { SPORT_FORMAT } from '../../features/competition/labels';
import { OfferingPicker } from '../../features/registration-finance/OfferingPicker';
import { readZonedInput } from '../../features/schedule-facilities/time';
import { Button } from '../../ui/Button';
import { StateView } from '../../ui/StateView';
import { inputZoneHint } from '../../ui/time';

type Competition = Schema<'Competition'>;
type Season = Schema<'Season'>;

const SEASON_KEYS = keys('/seasons', '/seasons/{id}', '/competitions/{id}/publication');

interface SeasonValues {
  name: string;
  ruleSetId: string;
  startsOn: string;
  endsOn: string;
  opensAt: string;
  closesAt: string;
  offeringRef: string;
}

const EMPTY: SeasonValues = {
  name: '',
  ruleSetId: '',
  startsOn: '',
  endsOn: '',
  opensAt: '',
  closesAt: '',
  offeringRef: '',
};

const valuesOf = (season: Season, zone: string | null): SeasonValues => ({
  name: season.name,
  ruleSetId: season.ruleSetId,
  startsOn: season.startsOn,
  endsOn: season.endsOn,
  opensAt: season.registrationOpensAt ? isoToZonedInput(season.registrationOpensAt, zone) : '',
  closesAt: season.registrationClosesAt ? isoToZonedInput(season.registrationClosesAt, zone) : '',
  offeringRef: '',
});

interface SeasonFormProps {
  competition: Pick<Competition, 'id' | 'sportFormat'>;
  /** The season to correct; absent adds a new one and opens it. */
  season?: Season;
  onSaved?: (season: Season) => void;
  onClose?: () => void;
}

/** The form, once it is known which clock its registration window is read in. */
export function SeasonForm(props: SeasonFormProps) {
  const clock = useSeasonClock(props.season?.id ?? null);
  // Kept from the first answer: a later one never changes what a typed time means.
  const [zone, setZone] = useState<{ value: string | null } | null>(null);
  if (!zone && clock.settled) setZone({ value: clock.zone });
  return zone ? (
    <SeasonFields {...props} zone={zone.value} />
  ) : (
    <StateView variant="loading" label="the facility time zone" />
  );
}

function SeasonFields({
  competition,
  season,
  zone,
  onSaved,
  onClose,
}: SeasonFormProps & { zone: string | null }) {
  const navigate = useNavigate();
  const choosesRules = !season || season.status === 'draft';
  const ruleSets = useApiQuery({
    path: '/rule-sets',
    request: { query: { format: competition.sportFormat, latestOnly: 'true' } },
    enabled: choosesRules,
  });
  // The version a draft season already uses stays a choice when a newer one exists.
  const current = useApiQuery({
    path: '/rule-sets/{id}',
    request: { path: { id: season?.ruleSetId ?? '' } },
    enabled: choosesRules && !!season,
  });
  const create = useApiCommand('post', '/seasons', { invalidate: SEASON_KEYS });
  const update = useApiCommand('patch', '/seasons/{id}', { invalidate: SEASON_KEYS });
  const reload = useRefetch(['/seasons/{id}']);
  const command = season ? update : create;
  const [values, setValues] = useState<SeasonValues>(season ? valuesOf(season, zone) : EMPTY);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [unchanged, setUnchanged] = useState(false);
  const apiErrors = fieldErrorsOf(command.error);
  const set = (field: keyof SeasonValues) => (value: string) => {
    setUnchanged(false);
    setValues((before) => ({ ...before, [field]: value }));
  };

  const submit = () => {
    const found: Record<string, string> = {};
    const { startsOn, endsOn, opensAt, closesAt } = values;
    if (!values.name.trim()) found.name = 'Enter the season name.';
    if (!values.ruleSetId) found.ruleSetId = 'Choose the rule-set version this season uses.';
    if (!startsOn) found.startsOn = 'Enter the first day.';
    if (!endsOn) found.endsOn = 'Enter the last day.';
    if (startsOn && endsOn && startsOn > endsOn) found.endsOn = 'The last day is before the first.';
    const opens = readZonedInput(opensAt, zone);
    const closes = readZonedInput(closesAt, zone);
    if (opens.error) found.opensAt = opens.error;
    if (closes.error) found.closesAt = closes.error;
    else if (opens.iso && closes.iso && opens.iso > closes.iso)
      found.closesAt = 'Registration closes before it opens.';
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    if (!season) {
      void create
        .submit({
          body: {
            competitionId: competition.id,
            name: values.name.trim(),
            ruleSetId: values.ruleSetId,
            startsOn,
            endsOn,
            ...(opens.iso ? { registrationOpensAt: opens.iso } : {}),
            ...(closes.iso ? { registrationClosesAt: closes.iso } : {}),
            ...(values.offeringRef ? { registrationOfferingRef: values.offeringRef } : {}),
          },
        })
        .then((saved) => {
          onSaved?.(saved);
          return navigate(`/leagues/seasons/${saved.id}`);
        })
        .catch(() => undefined);
      return;
    }
    const before = valuesOf(season, zone);
    const changed = {
      ...(values.name.trim() !== before.name ? { name: values.name.trim() } : {}),
      ...(choosesRules && values.ruleSetId !== before.ruleSetId
        ? { ruleSetId: values.ruleSetId }
        : {}),
      ...(startsOn !== before.startsOn ? { startsOn } : {}),
      ...(endsOn !== before.endsOn ? { endsOn } : {}),
      ...(opensAt !== before.opensAt ? { registrationOpensAt: opens.iso ?? null } : {}),
      ...(closesAt !== before.closesAt ? { registrationClosesAt: closes.iso ?? null } : {}),
    };
    if (Object.keys(changed).length === 0) {
      setUnchanged(true);
      return;
    }
    void update
      .submit({
        path: { id: season.id },
        body: { ...changed, expectedRevision: season.revision },
      })
      .then((saved) => onSaved?.(saved))
      .catch(() => undefined);
  };

  const listed = ruleSets.data ?? [];
  const versions =
    current.data && !listed.some((r) => r.id === current.data?.id)
      ? [current.data, ...listed]
      : listed;
  const options = versions.map((r) => ({ value: r.id, label: `${r.name}, version ${r.version}` }));
  return (
    <form
      className="form"
      noValidate
      aria-label={season ? `Edit ${season.name}` : 'New season'}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="Season name"
        required
        value={values.name}
        onChange={set('name')}
        error={problems.name ?? apiErrors.name}
      />
      {!season && ruleSets.data && ruleSets.data.length === 0 ? (
        <StateView
          variant="empty"
          title={`No rule set for ${SPORT_FORMAT[competition.sportFormat]}`}
          description="A season needs a rule-set version of the competition's format. Create one under Rule sets first."
        />
      ) : null}
      {choosesRules ? (
        <SelectField
          label="Rule-set version"
          required
          value={values.ruleSetId}
          onChange={set('ruleSetId')}
          options={options}
          error={problems.ruleSetId ?? apiErrors.ruleSetId}
          hint={
            ruleSets.error
              ? `Rule sets could not be loaded (${ruleSets.error.code}).`
              : `Only the latest versions for ${SPORT_FORMAT[competition.sportFormat]} are listed.`
          }
        />
      ) : null}
      <div className="field-grid">
        <TextField
          label="First day"
          type="date"
          required
          value={values.startsOn}
          onChange={set('startsOn')}
          error={problems.startsOn ?? apiErrors.startsOn}
        />
        <TextField
          label="Last day"
          type="date"
          required
          value={values.endsOn}
          onChange={set('endsOn')}
          error={problems.endsOn ?? apiErrors.endsOn}
        />
        <TextField
          label="Registration opens"
          type="datetime-local"
          value={values.opensAt}
          onChange={set('opensAt')}
          error={problems.opensAt}
          hint={inputZoneHint(zone)}
        />
        <TextField
          label="Registration closes"
          type="datetime-local"
          value={values.closesAt}
          onChange={set('closesAt')}
          error={problems.closesAt}
          hint={inputZoneHint(zone)}
        />
      </div>
      {season ? null : (
        <fieldset>
          <legend>Registration offering</legend>
          <p className="caption">
            The offering teams and players register through. The waivers and forms it requires are
            checked before each game. You can also choose it later on the season.
          </p>
          <OfferingPicker
            label="Registration"
            value={values.offeringRef}
            onChange={set('offeringRef')}
          />
        </fieldset>
      )}
      <div className="actions">
        <CommandButton type="submit" busy={command.isProcessing}>
          {season ? 'Save the season' : 'Create season (draft)'}
        </CommandButton>
        {onClose ? (
          <Button variant="secondary" onClick={onClose}>
            Close without saving
          </Button>
        ) : null}
      </div>
      {unchanged ? <p className="caption">Nothing has changed yet.</p> : null}
      <CommandError
        error={command.error}
        onRetry={submit}
        onReload={() => {
          command.reset();
          reload();
        }}
      />
    </form>
  );
}
