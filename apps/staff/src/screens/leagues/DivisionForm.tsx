/**
 * Adding a division to a season and correcting one (SCR-S-08; SPK-COMP-001, SPK-COMP-003, §4.9):
 * the name, the documented criteria (age band, level, category, format), the facility and the team
 * capacity. A correction sends only the fields that changed, with the division's
 * `expectedRevision`; the API refuses a capacity below the teams already placed and the answer is
 * shown as it is. Which combinations are approved is pending DEC-048, so nothing is preset.
 *
 * The public pages (SPK-SCHED-010) show a season only while every division of it states a minimum
 * age of 18 or more: the form says so beside the field and warns, before saving, when the
 * competition is public and this division would take its season off the public pages.
 */
import type { Schema } from '@sportspark/api-client';
import { useEffect, useRef, useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, fieldErrorsOf } from '../../features/competition/CommandError';
import { useFacilityDirectory, useFacilityOptions } from '../../features/competition/facilities';
import { keys, SuccessNote, useRefetch } from '../../features/competition/feedback';
import {
  NumberField,
  SelectField,
  TextField,
  parseWholeNumber,
} from '../../features/competition/fields';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';

type Season = Schema<'Season'>;
type Division = Schema<'Division'>;

/** The youngest age a public season may state (the API's rule; proposed, pending DEC-100). */
const PUBLIC_MINIMUM_AGE = 18;

/** Everything that shows a division's name, criteria, facility or capacity. */
export const DIVISION_KEYS = keys(
  '/divisions',
  '/divisions/{id}',
  '/seasons/{id}/waiting-list',
  '/competitions/{id}/publication',
);

interface DivisionValues {
  name: string;
  minAge: string;
  maxAge: string;
  level: string;
  category: string;
  format: string;
  facilityId: string;
  capacity: string;
}

const EMPTY: DivisionValues = {
  name: '',
  minAge: '',
  maxAge: '',
  level: '',
  category: '',
  format: '',
  facilityId: '',
  capacity: '',
};

const words = (value: number | null | undefined) =>
  value === null || value === undefined ? '' : String(value);

function valuesOf(division: Division): DivisionValues {
  const { criteria } = division;
  return {
    name: division.name,
    minAge: words(criteria.ageBand?.minAge),
    maxAge: words(criteria.ageBand?.maxAge),
    level: criteria.level ?? '',
    category: criteria.category ?? '',
    format: criteria.format ?? '',
    facilityId: division.facilityId ?? '',
    capacity: words(division.capacityTeamEntries),
  };
}

function check(values: DivisionValues): Record<string, string> {
  const problems: Record<string, string> = {};
  if (!values.name.trim()) problems.name = 'Enter the division name.';
  const min = values.minAge.trim() ? parseWholeNumber(values.minAge) : null;
  const max = values.maxAge.trim() ? parseWholeNumber(values.maxAge) : null;
  if (values.minAge.trim() && min === null) problems.minAge = 'Enter a whole number of years.';
  if (values.maxAge.trim() && max === null) problems.maxAge = 'Enter a whole number of years.';
  if (min !== null && max !== null && min > max)
    problems.maxAge = 'The maximum age is below the minimum.';
  const capacity = values.capacity.trim() ? parseWholeNumber(values.capacity) : null;
  if (values.capacity.trim() && (capacity === null || capacity < 1))
    problems.capacity = 'Enter at least 1 team, or leave empty.';
  return problems;
}

/** The checked values as the API takes them. */
function toFields(values: DivisionValues) {
  const age = (value: string) => (value.trim() ? parseWholeNumber(value) : null);
  const minAge = age(values.minAge);
  const maxAge = age(values.maxAge);
  return {
    name: values.name.trim(),
    criteria: {
      ageBand: minAge !== null || maxAge !== null ? { minAge, maxAge } : null,
      level: values.level.trim() || null,
      category: values.category.trim() || null,
      format: values.format.trim() || null,
    },
    facilityId: values.facilityId || null,
    capacityTeamEntries: values.capacity.trim() ? parseWholeNumber(values.capacity) : null,
  };
}

export function DivisionForm({
  season,
  division,
  isPublic,
  takeFocus = false,
  onSaved,
  onClose,
}: {
  season: Season;
  /** The division to correct; absent adds a new one. */
  division?: Division;
  /** Whether the season's competition is public right now. */
  isPublic: boolean;
  /** The form was opened by a link from another page: bring it into view and focus it. */
  takeFocus?: boolean;
  onSaved?: (division: Division) => void;
  onClose?: () => void;
}) {
  const create = useApiCommand('post', '/divisions', { invalidate: DIVISION_KEYS });
  const update = useApiCommand('patch', '/divisions/{id}', { invalidate: DIVISION_KEYS });
  const reload = useRefetch(['/divisions']);
  const command = division ? update : create;
  const [values, setValues] = useState<DivisionValues>(division ? valuesOf(division) : EMPTY);
  const [problems, setProblems] = useState<Record<string, string>>({});
  const [unchanged, setUnchanged] = useState(false);
  const apiErrors = fieldErrorsOf(command.error);
  const options = useFacilityOptions();
  const directory = useFacilityDirectory();
  // A facility outside the viewer's own is still named, and never dropped by saving.
  const facilities =
    division?.facilityId && !options.some((o) => o.value === division.facilityId)
      ? [
          ...options,
          {
            value: division.facilityId,
            label: directory.name(division.facilityId) ?? 'A facility',
          },
        ]
      : options;
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (takeFocus) form.current?.focus();
  }, [takeFocus]);

  const set = (field: keyof DivisionValues) => (value: string) => {
    setUnchanged(false);
    setValues((current) => ({ ...current, [field]: value }));
  };
  const minAge = values.minAge.trim() ? parseWholeNumber(values.minAge) : null;
  const leavesPublicPages = isPublic && (minAge === null || minAge < PUBLIC_MINIMUM_AGE);

  const submit = () => {
    const found = check(values);
    setProblems(found);
    if (Object.keys(found).length > 0) return;
    const fields = toFields(values);
    if (!division) {
      void create
        .submit({
          body: {
            seasonId: season.id,
            name: fields.name,
            criteria: fields.criteria,
            ...(fields.facilityId ? { facilityId: fields.facilityId } : {}),
            ...(fields.capacityTeamEntries !== null
              ? { capacityTeamEntries: fields.capacityTeamEntries }
              : {}),
          },
        })
        .then((saved) => {
          setValues(EMPTY);
          onSaved?.(saved);
        })
        .catch(() => undefined);
      return;
    }
    const before = toFields(valuesOf(division));
    const changed = Object.fromEntries(
      (Object.keys(fields) as (keyof typeof fields)[])
        .filter((key) => JSON.stringify(fields[key]) !== JSON.stringify(before[key]))
        .map((key) => [key, fields[key]]),
    ) as Partial<typeof fields>;
    if (Object.keys(changed).length === 0) {
      setUnchanged(true);
      return;
    }
    void update
      .submit({
        path: { id: division.id },
        body: { ...changed, expectedRevision: division.revision },
      })
      .then((saved) => onSaved?.(saved))
      .catch(() => undefined);
  };

  return (
    <form
      ref={form}
      tabIndex={-1}
      className="form"
      noValidate
      aria-label={division ? `Edit ${division.name}` : 'New division'}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <TextField
        label="Division name"
        required
        value={values.name}
        onChange={set('name')}
        error={problems.name ?? apiErrors.name}
      />
      <fieldset>
        <legend>Documented criteria</legend>
        <div className="field-grid">
          <NumberField
            label="Minimum age"
            value={values.minAge}
            onChange={set('minAge')}
            error={problems.minAge}
            hint="Adult leagues need 18 or more to appear on the public page."
          />
          <NumberField
            label="Maximum age"
            value={values.maxAge}
            onChange={set('maxAge')}
            error={problems.maxAge}
          />
          <TextField label="Playing level" value={values.level} onChange={set('level')} />
          <TextField
            label="Competition category"
            value={values.category}
            onChange={set('category')}
          />
          <TextField label="Format" value={values.format} onChange={set('format')} />
        </div>
        <p className="caption">
          Ages are evaluated from the date of birth at the rule set&apos;s reference date, never a
          stored age.
        </p>
      </fieldset>
      <div className="field-grid">
        <SelectField
          label="Facility"
          value={values.facilityId}
          onChange={set('facilityId')}
          options={facilities}
          placeholder="No facility"
          hint="Where the division plays. Its times are shown in this facility's time zone."
        />
        <NumberField
          label="Team capacity"
          value={values.capacity}
          onChange={set('capacity')}
          error={problems.capacity ?? apiErrors.capacityTeamEntries}
          hint="Leave empty for no division limit."
        />
      </div>
      {leavesPublicPages ? (
        <p>
          <StatusBadge tone="warning" label="Not shown publicly" />{' '}
          <span className="caption">
            This competition is public. While this division has no minimum age of 18 or more,{' '}
            {season.name} is not shown on the public pages. Other seasons stay as they are.
          </span>
        </p>
      ) : null}
      <div className="actions">
        <CommandButton type="submit" busy={command.isProcessing}>
          {division ? 'Save the division' : 'Create division'}
        </CommandButton>
        {onClose ? (
          <Button variant="secondary" onClick={onClose}>
            Close without saving
          </Button>
        ) : null}
      </div>
      {unchanged ? <p className="caption">Nothing has changed yet.</p> : null}
      {!division && create.status === 'success' && create.data ? (
        <SuccessNote>{`Division ${create.data.name} created`}</SuccessNote>
      ) : null}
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
