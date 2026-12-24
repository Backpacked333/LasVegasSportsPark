/**
 * SCR-S-10 The officials of one game (SPK-STAFF-002, SPK-STAFF-003, SPK-READY-001): how many
 * referees it needs, who was asked and who accepted. The number comes from the division's schedule
 * plan when it names one, and is set or changed here for a single game
 * (`POST`/`PATCH /v1/assignment-requirements`). Only an accepted referee counts. "Find a referee"
 * ranks who is free and qualified and offers the game (`POST /v1/assignments`), the same list the
 * assignments page uses.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError } from '../../features/competition/CommandError';
import { SuccessNote, keys, useRefetch } from '../../features/competition/feedback';
import { NumberField, parseWholeNumber } from '../../features/competition/fields';
import { formatInstant } from '../../features/competition/format';
import { humanizeCode } from '../../features/competition/labels';
import { nameOf, usePersonNames } from '../../features/operations/context';
import { ASSIGNMENT_STATUS } from '../../features/operations/labels';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import { OpenSlotCandidatesCard } from '../staff/AssignmentsScreen';

type Requirement = Schema<'AssignmentRequirement'>;
type Assignment = Schema<'Assignment'>;

/** The role a schedule plan asks for; the number on this page is that role's. */
const REFEREE = 'referee';
const OFFICIALS_READS = keys(
  '/assignment-requirements',
  '/assignment-requirements/{id}/candidates',
  '/assignments',
  '/fixtures/{id}/readiness',
  '/seasons/{id}/readiness',
  '/reports/uncovered-assignments',
);

function RefereesNeeded({
  fixtureId,
  requirement,
  onSaved,
}: {
  fixtureId: string;
  requirement: Requirement | null;
  /** The form starts over with the saved number, so the note stands beside it. */
  onSaved: (saved: boolean) => void;
}) {
  const [count, setCount] = useState(requirement ? String(requirement.requiredCount) : '');
  const [problem, setProblem] = useState<string | null>(null);
  const create = useApiCommand('post', '/assignment-requirements', { invalidate: OFFICIALS_READS });
  const update = useApiCommand('patch', '/assignment-requirements/{id}', {
    invalidate: OFFICIALS_READS,
  });
  const refetch = useRefetch(['/assignment-requirements']);
  const command = requirement ? update : create;
  const settle = (sent: Promise<unknown>) =>
    void sent.then(() => onSaved(true)).catch(() => undefined);
  const submit = () => {
    const requiredCount = parseWholeNumber(count);
    onSaved(false);
    if (requiredCount === null || requiredCount < 0 || requiredCount > 10) {
      setProblem('Enter 0 to 10 referees.');
      return;
    }
    setProblem(null);
    settle(
      requirement
        ? update.submit({
            path: { id: requirement.id },
            body: { requiredCount, expectedRevision: requirement.revision },
          })
        : create.submit({
            body: {
              targetType: 'fixture',
              targetId: fixtureId,
              kind: 'official',
              role: REFEREE,
              requiredCount,
            },
          }),
    );
  };
  return (
    <form
      className="form"
      noValidate
      aria-label="Referees needed"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <NumberField
        label="Referees needed"
        value={count}
        onChange={(next) => {
          setCount(next);
          setProblem(null);
        }}
        error={problem ?? undefined}
        hint={
          requirement
            ? 'Enter 0 if this game needs none.'
            : 'Nobody has said how many this game needs, so a missing referee is not flagged. Enter 0 if it needs none.'
        }
      />
      <div className="actions">
        <CommandButton type="submit" variant="secondary" busy={command.isProcessing}>
          Save the number
        </CommandButton>
      </div>
      <CommandError
        error={command.error}
        onRetry={() => settle(requirement ? update.resend() : create.resend())}
        onReload={() => {
          command.reset();
          refetch();
        }}
      />
    </form>
  );
}

function Role({
  requirement: r,
  title,
  when,
  timeZone,
  canOffer,
}: {
  requirement: Requirement;
  title: string;
  when: string | undefined;
  timeZone: string | null;
  canOffer: boolean;
}) {
  const [finding, setFinding] = useState(false);
  const { accepted, offered, proposed } = r.coverage;
  const open = Math.max(0, r.requiredCount - accepted);
  const role = humanizeCode(r.role);
  return (
    <li data-role={r.role}>
      <span className="row-title">{role}</span>{' '}
      <StatusBadge
        tone={open === 0 ? 'success' : 'warning'}
        label={
          r.requiredCount === 0 ? 'None needed' : open === 0 ? 'Covered' : `${open} still needed`
        }
      />{' '}
      {r.requiredCount === 0 ? null : (
        <span className="caption">
          {accepted} of {r.requiredCount} accepted
          {offered > 0 ? `, ${offered} asked and not answered` : ''}
          {proposed > 0 ? `, ${proposed} proposed and not asked` : ''}
        </span>
      )}
      {open > 0 && canOffer && !finding ? (
        <div className="actions">
          <Button variant="secondary" onClick={() => setFinding(true)}>
            {r.role === REFEREE ? 'Find a referee' : `Find: ${role}`}
          </Button>
        </div>
      ) : null}
      {finding && canOffer ? (
        <OpenSlotCandidatesCard
          seed={{ key: r.id, requirementId: r.id, title, when, timezone: timeZone }}
          onClose={() => setFinding(false)}
        />
      ) : null}
    </li>
  );
}

function People({ assignments }: { assignments: Assignment[] }) {
  const names = usePersonNames(useMemo(() => assignments.map((a) => a.personId), [assignments]));
  if (assignments.length === 0) return <p>Nobody has been asked yet.</p>;
  return (
    <ul className="list" aria-label="Asked for this game">
      {assignments.map((a) => (
        <li key={a.id}>
          <Link to={`/staff/assignments/${a.id}`} className="row-title">
            {nameOf(names, a.personId)}
          </Link>{' '}
          <span className="caption">{humanizeCode(a.role)}</span>{' '}
          <StatusBadge
            tone={ASSIGNMENT_STATUS[a.status].tone}
            label={ASSIGNMENT_STATUS[a.status].label}
          />
        </li>
      ))}
    </ul>
  );
}

/** Shown for a scheduled game to a role that may read assignments; a bye has no officials. */
export function FixtureOfficials({
  fixture,
  title,
  timeZone,
}: {
  fixture: Schema<'FixtureDetail'>;
  title: string;
  timeZone: string | null;
}) {
  const permissions = usePermissions();
  const readable = permissions.isPermitted('workforce.view_assignments') === true;
  const shown = readable && fixture.away !== null && fixture.status === 'scheduled';
  const target = { targetType: 'fixture', targetId: fixture.id } as const;
  const requirements = useApiQuery({
    path: '/assignment-requirements',
    request: { query: target },
    enabled: shown,
  });
  const assignments = useApiQuery({
    path: '/assignments',
    request: { query: { ...target, limit: 50 } },
    enabled: shown,
  });
  const [saved, setSaved] = useState(false);
  if (!shown) return null;
  const canChange = permissions.isPermitted('workforce.manage_requirements') === true;
  const canOffer = permissions.isPermitted('workforce.propose_assignment') === true;
  const when = fixture.scheduledStart ? formatInstant(fixture.scheduledStart, timeZone) : undefined;
  return (
    <section className="panel" aria-labelledby="fixture-officials-title">
      <h3 id="fixture-officials-title">Referees and other officials</h3>
      <QueryBoundary
        query={requirements}
        label="the officials this game needs"
        empty={{ title: '', description: '' }}
      >
        {(needed) => {
          const referee = needed.find((r) => r.role === REFEREE) ?? null;
          return (
            <>
              {needed.length > 0 ? (
                <ul className="list" aria-label="Officials needed">
                  {needed.map((r) => (
                    <Role
                      key={r.id}
                      requirement={r}
                      title={title}
                      when={when}
                      timeZone={timeZone}
                      canOffer={canOffer}
                    />
                  ))}
                </ul>
              ) : null}
              {canChange ? (
                <RefereesNeeded
                  key={referee ? `${referee.id}:${referee.revision}` : 'none'}
                  fixtureId={fixture.id}
                  requirement={referee}
                  onSaved={setSaved}
                />
              ) : needed.length === 0 ? (
                <p>Nobody has said how many officials this game needs.</p>
              ) : null}
            </>
          );
        }}
      </QueryBoundary>
      {saved ? <SuccessNote>Referees needed: saved</SuccessNote> : null}
      {assignments.data ? <People assignments={assignments.data.items} /> : null}
    </section>
  );
}
