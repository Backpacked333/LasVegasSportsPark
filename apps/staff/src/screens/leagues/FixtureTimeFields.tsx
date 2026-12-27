/**
 * When and where a game is played, as staff enter it (SPK-SCHED-001, SPK-SCHED-008, SPK-FIX-002):
 * a facility, the field or fields, a start in the facility's own time and a length. Shared by the
 * forms that give a game its date (`FixtureScheduleForm`) and that add one (`AddGameForm`). The
 * free start times of the chosen day come from `GET /v1/resource-availability`, the same rules the
 * command checks again; the lists are help, never a hold.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo, useState } from 'react';
import { hasAnswered } from '../../api/facility-directory';
import { useApiQuery } from '../../api/useApiQuery';
import { useFacilityDirectory, useFacilityOptions } from '../../features/competition/facilities';
import { NumberField, SelectField, parseWholeNumber } from '../../features/competition/fields';
import { formatDateOnly } from '../../features/competition/format';
import {
  LocalDateTimeField,
  emptyLocal,
  localFromInstant,
  toInstant,
  type LocalDateTime,
} from '../../features/schedule-facilities/LocalDateTimeField';
import { ResourceChecklist } from '../../features/schedule-facilities/ResourceChecklist';
import {
  clockOf,
  formatLocalDate,
  localDaysWindow,
  localTimeOf,
  minutesBetween,
} from '../../features/schedule-facilities/time';
import { useNow } from '../../providers/AppProviders';
import { StatusBadge } from '../../ui/StatusBadge';

/** Used when neither the game nor its division's schedule plan says how long a game is. */
export const DEFAULT_GAME_MINUTES = 60;
const LONGEST_GAME_MINUTES = 24 * 60;
/** Free start times are looked up this many minutes apart. */
const FREE_TIME_STEP_MINUTES = 30;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface FixtureTime {
  facilityId: string;
  resourceIds: string[];
  start: LocalDateTime;
  /** Length of the game in minutes, as typed. */
  minutes: string;
}

export type FixtureTimeProblems = Partial<
  Record<'facilityId' | 'resourceIds' | 'start' | 'minutes', string>
>;

/** The API's schedule of a complete entry, or what is missing from it. */
export function readFixtureTime(
  value: FixtureTime,
  timeZone: string | null,
):
  | { ok: true; schedule: Omit<Schema<'FixtureSchedule'>, 'publish'> }
  | { ok: false; problems: FixtureTimeProblems } {
  const problems: FixtureTimeProblems = {};
  if (!value.facilityId || !timeZone) problems.facilityId = 'Choose a facility.';
  if (value.resourceIds.length === 0) problems.resourceIds = 'Choose at least one field.';
  const minutes = parseWholeNumber(value.minutes);
  if (minutes === null || minutes < 5 || minutes > LONGEST_GAME_MINUTES)
    problems.minutes = 'Enter how long the game takes, in minutes.';
  const start = timeZone ? toInstant(value.start, timeZone) : null;
  if (start && !start.ok) problems.start = start.message;
  if (Object.keys(problems).length > 0 || !start?.ok || minutes === null) {
    return { ok: false, problems };
  }
  return {
    ok: true,
    schedule: {
      facilityId: value.facilityId,
      resourceIds: value.resourceIds,
      scheduledStart: start.instant,
      scheduledEnd: new Date(Date.parse(start.instant) + minutes * 60_000).toISOString(),
    },
  };
}

/**
 * What a game's date form starts from: the game's own time, place and length when it has them;
 * otherwise the length and place of its division's newest schedule plan. `settled` is false until
 * the reads that decide it have answered.
 */
export function useFixtureTimeDefaults(game: {
  divisionId: string | null;
  venue: Schema<'FixtureVenue'> | null;
  scheduledStart: string | null;
  scheduledEnd: string | null;
}): { settled: boolean; initial: FixtureTime } {
  const directory = useFacilityDirectory();
  const options = useFacilityOptions();
  const division = useApiQuery({
    path: '/divisions/{id}',
    request: { path: { id: game.divisionId ?? '' } },
    enabled: game.divisionId !== null,
  });
  const plans = useApiQuery({
    path: '/divisions/{id}/fixture-specifications',
    request: { path: { id: game.divisionId ?? '' } },
    enabled: game.divisionId !== null,
  });
  const plan = plans.data?.items[0];
  const facilityId =
    game.venue?.facilityId ??
    plan?.facilityId ??
    division.data?.facilityId ??
    (options.length === 1 ? (options[0]?.value ?? '') : '');
  const zone = game.venue?.timezone ?? directory.timezone(facilityId);
  const { scheduledStart, scheduledEnd } = game;
  return {
    settled:
      directory.loaded &&
      (game.divisionId === null || (hasAnswered(division) && hasAnswered(plans))),
    initial: {
      facilityId,
      resourceIds:
        game.venue?.resources.map((r) => r.id) ??
        (plan && plan.requiredResourceIds.length === 1 ? [...plan.requiredResourceIds] : []),
      start: scheduledStart && zone ? localFromInstant(scheduledStart, zone) : emptyLocal(),
      minutes: String(
        scheduledStart && scheduledEnd
          ? minutesBetween(scheduledStart, scheduledEnd)
          : (plan?.matchDurationMinutes ?? DEFAULT_GAME_MINUTES),
      ),
    },
  };
}

/** Start times at which every chosen field is free, on the chosen day. */
function FreeTimes({
  value,
  timeZone,
  onPick,
}: {
  value: FixtureTime;
  timeZone: string;
  onPick: (start: string) => void;
}) {
  const date = value.start.date;
  const minutes = parseWholeNumber(value.minutes);
  const ready =
    DATE.test(date) &&
    value.resourceIds.length > 0 &&
    minutes !== null &&
    minutes >= 5 &&
    minutes <= LONGEST_GAME_MINUTES;
  const window = useMemo(
    () => (DATE.test(date) ? localDaysWindow(date, 1, timeZone) : { start: '', end: '' }),
    [date, timeZone],
  );
  const availability = useApiQuery({
    path: '/resource-availability',
    request: {
      query: {
        facilityId: value.facilityId,
        start: window.start,
        end: window.end,
        durationMinutes: minutes ?? DEFAULT_GAME_MINUTES,
        stepMinutes: FREE_TIME_STEP_MINUTES,
      },
    },
    enabled: ready,
  });
  if (!ready) {
    return <p className="caption">Choose a day and a field to see when it is free.</p>;
  }
  if (availability.error) {
    return (
      <p className="caption">
        Free times could not be read. You can still enter a time: it is checked when you save.
      </p>
    );
  }
  if (!availability.data) {
    return (
      <p className="caption" aria-busy="true">
        Looking up free times…
      </p>
    );
  }
  const slotsOf = new Map(
    availability.data.resources.map((r) => [r.resourceId, new Set(r.slots.map((s) => s.start))]),
  );
  const [first, ...rest] = value.resourceIds;
  const free = [...(slotsOf.get(first ?? '') ?? [])]
    .filter((start) => rest.every((id) => slotsOf.get(id)?.has(start)))
    .sort();
  if (free.length === 0) {
    return (
      <p role="status">
        Nothing is free for {minutes} minutes on {formatLocalDate(date)}. Choose another day or
        field.
      </p>
    );
  }
  return (
    <div role="group" aria-label={`Free start times on ${formatLocalDate(date)}`}>
      <p className="caption">
        The field is free on {formatLocalDate(date)} at these times. The teams’ other games are
        checked when you save.
      </p>
      <div className="actions">
        {free.map((start) => {
          const time = localTimeOf(start, timeZone);
          return (
            <button
              key={start}
              type="button"
              className="button button-secondary button-sm"
              aria-pressed={value.start.time === time}
              onClick={() => onPick(time)}
            >
              {clockOf(start, timeZone)}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function FixtureTimeFields({
  value,
  onChange,
  problems,
  seasonId,
  facilityLocked = false,
}: {
  value: FixtureTime;
  onChange: (next: FixtureTime) => void;
  problems: FixtureTimeProblems;
  /** The season the game is in: a date outside it is pointed out, never refused. */
  seasonId: string;
  /** A game that is moved stays at its facility (the move is one change of one event). */
  facilityLocked?: boolean;
}) {
  const directory = useFacilityDirectory();
  const options = useFacilityOptions();
  const timeZone = directory.timezone(value.facilityId);
  const resources = useApiQuery({
    path: '/resources',
    request: { query: { facilityId: value.facilityId } },
    enabled: value.facilityId !== '',
  });
  const bookable = (resources.data ?? []).filter((r) => r.status === 'active');
  const now = useNow(60_000);
  const start = timeZone ? toInstant(value.start, timeZone) : null;
  const past = start?.ok === true && Date.parse(start.instant) < now.getTime();
  const season = useApiQuery({
    path: '/seasons/{id}',
    request: { path: { id: seasonId } },
    staleTime: 60_000,
  }).data;
  const day = value.start.date;
  const outside =
    season !== undefined && DATE.test(day) && (day < season.startsOn || day > season.endsOn);
  // Keep a one-facility organization free of a choice it does not have.
  const [showFacility] = useState(!facilityLocked && options.length !== 1);
  return (
    <>
      {showFacility || !value.facilityId ? (
        <SelectField
          label="Facility"
          value={value.facilityId}
          onChange={(facilityId) => onChange({ ...value, facilityId, resourceIds: [] })}
          options={options}
          required
          error={problems.facilityId}
        />
      ) : null}
      {value.facilityId && timeZone ? (
        <>
          <NumberField
            label="Length of the game (minutes)"
            value={value.minutes}
            onChange={(minutes) => onChange({ ...value, minutes })}
            required
            error={problems.minutes}
          />
          {resources.error ? (
            <p className="error-text" role="alert">
              The fields of this facility could not be read ({resources.error.code}).
            </p>
          ) : (
            <ResourceChecklist
              legend="Field"
              resources={bookable}
              value={value.resourceIds}
              onChange={(resourceIds) => onChange({ ...value, resourceIds })}
              error={problems.resourceIds}
            />
          )}
          <LocalDateTimeField
            label="Start"
            value={value.start}
            onChange={(start) => onChange({ ...value, start })}
            timeZone={timeZone}
            required
            showErrors={problems.start !== undefined}
          />
          {past || outside ? (
            <p role="status">
              {past ? <StatusBadge tone="warning" label="This time is in the past" /> : null}{' '}
              {outside ? (
                <>
                  <StatusBadge tone="warning" label="This date is outside the season" />{' '}
                  <span className="caption">
                    {season.name} runs from {formatDateOnly(season.startsOn)} to{' '}
                    {formatDateOnly(season.endsOn)}.
                  </span>{' '}
                </>
              ) : null}
              <span className="caption">Check the date: both teams are told this time.</span>
            </p>
          ) : null}
          <FreeTimes
            value={value}
            timeZone={timeZone}
            onPick={(time) => onChange({ ...value, start: { date: value.start.date, time } })}
          />
        </>
      ) : null}
    </>
  );
}
