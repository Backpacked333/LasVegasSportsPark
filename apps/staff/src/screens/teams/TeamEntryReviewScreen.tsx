/**
 * SCR-S-16 Team entry review (SPK-COMP-004 approval, financial status, roster completion and
 * competition eligibility kept distinct, with what is missing and who can resolve it;
 * SPK-REG-007, SPK-CAP-005, SPK-AT-003, SPK-UX-008). The four facets are shown side by side and
 * never merged: "approved" never means paid or roster-complete. Approve (optionally placing the
 * entry in a division) and decline need `expectedRevision`; a decline needs a reason, checked here
 * before sending (validation failure) and again by the API. The financial facet is finance's answer
 * as the entry workspace (`GET /v1/team-entries/{id}`) reports it in `readiness.issues`
 * (R2-JOURNEYS-05): an open balance (`team_obligation_outstanding`), a status finance cannot confirm
 * (`financial_status_unknown`), or settled when neither is present. The bare obligation reference
 * is never shown as if it were a status.
 *
 * Team fee (SPK-PAY-004): an approved entry shows what the team was charged and what is left, with
 * a way to take the payment, or a form to charge it. Nothing is charged by approving a team, and no
 * amount is suggested; the form is there for the roles that may charge.
 *
 * Staff enter a team for a captain who did not apply in the app (`AddTeamForm.tsx`) and correct a
 * team's name (`RenameTeam.tsx`). An accepted team gets its division, or moves to another one
 * (`PlaceInDivision.tsx`).
 *
 * Team waiting list (SPK-COMP-006, proposed amendment PA-10; capability `team_waitlist`): with the
 * switch on, an applied entry can be made to wait for a full division, a placement that meets a
 * full division makes the entry wait, and the season's waiting list shows the order, the free
 * places and the offers, where staff offer a place to the team they choose.
 */
import { queueLabel } from '../../ui/codes';
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandButton } from '../../features/competition/CommandButton';
import { CommandError, ReasonList } from '../../features/competition/CommandError';
import { SuccessNote, useRefetch } from '../../features/competition/feedback';
import { SelectField, TextAreaField } from '../../features/competition/fields';
import { formatInstant, shortRef } from '../../features/competition/format';
import { ENTRY_ELIGIBILITY, TEAM_ENTRY_STATUS } from '../../features/competition/labels';
import { SeasonLinks } from '../../features/competition/nav';
import { CompeteHeader } from '../../features/competition/page';
import { WAITING_KEYS, WaitingListPanel } from '../../features/competition/WaitingListPanel';
import { SeasonEyebrow } from '../../features/competition/season-context';
import { ChargeForm, useMayCharge } from '../../features/registration-finance/ChargeForm';
import { formatMoney } from '../../features/registration-finance/format';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge, plainWords } from '../../ui/StatusBadge';
import { Toolbar } from '../../ui/glass/GlassCard';
import { AddTeamForm, CREATE_ENTRY_ACTION, ENTRY_KEYS } from './AddTeamForm';
import { PlaceInDivision, placesUsed } from './PlaceInDivision';
import { MANAGE_TEAM_ACTION, RenameTeam } from './RenameTeam';

type TeamEntry = Schema<'TeamEntry'>;
type Division = Schema<'Division'>;
type EntryStatus = Schema<'TeamEntryStatus'>;
type ReadinessIssue = Schema<'ReadinessIssue'>;

/** The readiness issues that carry the entry's financial status (R2-JOURNEYS-05, SPK-COMP-004). */
const FINANCIAL_ISSUES: Record<string, 'warning' | 'pending'> = {
  team_obligation_outstanding: 'warning',
  financial_status_unknown: 'pending',
};

/**
 * R2-JOURNEYS-05 (SPK-COMP-004, SPK-CAP-002): the entry's financial status from finance, read from
 * the entry workspace; staff who read financial records get the amounts and the due date in the
 * message, other staff the same status without them (the API decides).
 */
function FinancialFacet({ entryId }: { entryId: string }) {
  const workspace = useApiQuery({ path: '/team-entries/{id}', request: { path: { id: entryId } } });
  if (workspace.isPending)
    return <StatusBadge tone="pending" label="Checking the financial status" />;
  if (workspace.isError || !workspace.data) {
    return <StatusBadge tone="neutral" label="Financial status could not be read" />;
  }
  const issue: ReadinessIssue | undefined = workspace.data.readiness.issues.find(
    (i) => i.code in FINANCIAL_ISSUES,
  );
  if (!issue) return <StatusBadge tone="success" label="Settled" />;
  return (
    <>
      <StatusBadge
        tone={FINANCIAL_ISSUES[issue.code] ?? 'pending'}
        label={
          issue.code === 'team_obligation_outstanding'
            ? 'Open team balance'
            : 'Financial status not confirmed'
        }
      />{' '}
      <span className="caption">
        {issue.message} Resolved by: {queueLabel(issue.responsibleRole)}. Required action:{' '}
        {issue.requiredAction}
      </span>
    </>
  );
}

/**
 * The money of an approved team (SPK-PAY-004, SPK-PAY-005): its charges as finance reports them,
 * or the form that charges the season's fee. Absent for staff who may not read team money (§4.10).
 */
function TeamFee({ entry }: { entry: TeamEntry }) {
  const permissions = usePermissions();
  const mayCharge = useMayCharge();
  const mayTake = permissions.isPermitted('finance.record_tender') === true;
  const reads = permissions.isPermitted('finance.read_obligation') === true;
  const [charging, setCharging] = useState(false);
  const workspace = useApiQuery({
    path: '/team-entries/{id}',
    request: { path: { id: entry.id } },
    enabled: reads,
  });
  const charges = useApiQuery({
    path: '/obligations',
    request: { query: { teamEntryId: entry.id, limit: 20 } },
    enabled: reads,
  });
  if (!reads || charges.data === undefined) return null;
  const items = charges.data.items.filter((o) => o.status !== 'canceled');
  const captain = workspace.data?.roles?.find((r) => r.role === 'captain' && !r.effectiveTo);
  if (items.length > 0) {
    return (
      <ul className="list" aria-label={`Charges of ${entry.teamName}`}>
        {items.map((o) => (
          <li key={o.id}>
            <span>
              {o.description}: {formatMoney(o.totals.amountMinor, o.totals.currency)}
              <span className="caption">
                {' '}
                {o.status === 'open'
                  ? `${formatMoney(o.totals.remainingMinor, o.totals.currency)} left to pay`
                  : plainWords(o.status)}
              </span>
            </span>
            <Link to={`/finance/obligations/${o.id}`}>
              {o.status === 'open' && mayTake ? 'Take a payment' : 'Open the charge'}
            </Link>
          </li>
        ))}
      </ul>
    );
  }
  if (!mayCharge) return null;
  if (!charging) {
    return (
      <Button variant="secondary" onClick={() => setCharging(true)}>
        Charge the team fee
      </Button>
    );
  }
  // The captain is prefilled, so the form waits until the entry's roles were read (or could not be).
  if (workspace.data === undefined && !workspace.isError) return null;
  return (
    <ChargeForm
      debtor={{ kind: 'team_entry', teamEntryId: entry.id, teamName: entry.teamName }}
      source={{ kind: 'team_fee', id: entry.seasonId }}
      payerPersonId={captain?.personId ?? null}
      description={`${entry.teamName}: ${workspace.data?.season?.name ?? 'season'} team fee`}
    />
  );
}

/** The API lists at most this many games on a team's page; a full list may not be all of them. */
const LISTED_GAMES = 20;

/**
 * SPK-COMP-004, SPK-SCHED-009: said before a team is taken out. Its games stay on the schedule and
 * are decided one by one, so nobody thinks that they went with the team. Read from the same page
 * of the team as its financial status.
 */
function GamesAhead({ entryId }: { entryId: string }) {
  const team = useApiQuery({ path: '/team-entries/{id}', request: { path: { id: entryId } } });
  if (team.isPending) return null;
  if (!team.data) {
    return <p>Games this team still has ahead stay on the schedule until each one is decided.</p>;
  }
  const listed = team.data.upcomingFixtures;
  const games = listed.filter((g) => g.opponent && g.fixture.status !== 'canceled').length;
  if (games === 0) return null;
  const count = `${listed.length >= LISTED_GAMES ? 'at least ' : ''}${games} ${games === 1 ? 'game' : 'games'}`;
  return (
    <p>
      This team still has {count} ahead.{' '}
      {games === 1
        ? 'It stays on the schedule until somebody decides about it.'
        : 'They stay on the schedule until somebody decides about each one.'}
    </p>
  );
}

function EntryActions({ entry, divisions }: { entry: TeamEntry; divisions: readonly Division[] }) {
  const approve = useApiCommand('post', '/team-entries/{id}/approve', { invalidate: ENTRY_KEYS });
  const reject = useApiCommand('post', '/team-entries/{id}/reject', { invalidate: ENTRY_KEYS });
  const withdraw = useApiCommand('post', '/team-entries/{id}/withdraw', { invalidate: ENTRY_KEYS });
  // SPK-COMP-006: offered only while the organization has the team waiting list turned on.
  const wait = useApiCommand('post', '/team-entries/{id}/wait', { invalidate: WAITING_KEYS });
  const waitlistOn = usePermissions().isCapabilityEnabled('team_waitlist') === true;
  const [waitDivisionId, setWaitDivisionId] = useState('');
  const reload = useRefetch(['/team-entries']);
  type Kind = 'approve' | 'reject' | 'withdraw' | 'wait';
  const [mode, setMode] = useState<Kind | null>(null);
  // The command last sent: only its error and result are shown, and "Try again" repeats it (same
  // key), whatever form is open now.
  const [last, setLast] = useState<Kind | null>(null);
  const [divisionId, setDivisionId] = useState(entry.divisionId ?? '');
  const [note, setNote] = useState('');
  // Decline and withdraw keep separate reasons: a reason typed for one never goes with the other.
  const [reasons, setReasons] = useState<Record<'reject' | 'withdraw', string>>({
    reject: '',
    withdraw: '',
  });
  const [error, setError] = useState<string | null>(null);
  const commands = { approve, reject, withdraw, wait };
  const start = (kind: Kind) => {
    if (last !== kind) {
      for (const other of ['approve', 'reject', 'withdraw', 'wait'] as const) {
        if (other !== kind) commands[other].reset();
      }
    }
    setLast(kind);
  };

  const doApprove = () => {
    start('approve');
    void approve
      .submit({
        path: { id: entry.id },
        body: {
          expectedRevision: entry.revision,
          ...(divisionId ? { divisionId } : {}),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      })
      .catch(() => undefined);
  };
  const doReasoned = (kind: 'reject' | 'withdraw') => {
    const reason = reasons[kind];
    if (!reason.trim()) {
      setError(
        kind === 'reject' ? 'A decline needs a reason the captain will see.' : 'Give a reason.',
      );
      return;
    }
    setError(null);
    start(kind);
    const options = {
      path: { id: entry.id },
      body: { expectedRevision: entry.revision, reason: reason.trim() },
    };
    const sent = kind === 'reject' ? reject.submit(options) : withdraw.submit(options);
    void sent.catch(() => undefined);
  };
  const doWait = () => {
    start('wait');
    void wait
      .submit({
        path: { id: entry.id },
        body: {
          expectedRevision: entry.revision,
          ...(waitDivisionId ? { divisionId: waitDivisionId } : {}),
        },
      })
      .catch(() => undefined);
  };
  const onReload = () => {
    approve.reset();
    reject.reset();
    withdraw.reset();
    wait.reset();
    reload();
  };
  const success = last ? commands[last].data : undefined;
  const failure = last ? commands[last].error : null;

  if (entry.status === 'rejected' || entry.status === 'withdrawn') return null;
  return (
    <div className="form">
      <div className="actions">
        {entry.status === 'applied' ? (
          <>
            <Button variant="secondary" onClick={() => setMode('approve')}>
              Approve
            </Button>
            <Button variant="secondary" onClick={() => setMode('reject')}>
              Decline
            </Button>
            {waitlistOn && entry.divisionId === null ? (
              <Button variant="secondary" onClick={() => setMode('wait')}>
                Add to the waiting list
              </Button>
            ) : null}
          </>
        ) : null}
        {entry.status === 'waiting' ? (
          <Button variant="secondary" onClick={() => setMode('reject')}>
            Decline
          </Button>
        ) : null}
        <Button variant="secondary" onClick={() => setMode('withdraw')}>
          Withdraw
        </Button>
      </div>
      <PlaceInDivision entry={entry} divisions={divisions} />
      {mode === 'approve' ? (
        <form
          className="form"
          noValidate
          aria-label="Approve the entry"
          onSubmit={(event) => {
            event.preventDefault();
            doApprove();
          }}
        >
          <SelectField
            label="Place in division"
            value={divisionId}
            onChange={setDivisionId}
            options={divisions.map((d) => ({ value: d.id, label: placesUsed(d) }))}
            placeholder="Do not place yet"
            hint="Division capacity is checked when the entry is placed."
          />
          <TextAreaField label="Approval note" value={note} onChange={setNote} />
          <CommandButton type="submit" busy={approve.isProcessing}>
            Approve the entry
          </CommandButton>
        </form>
      ) : null}
      {mode === 'wait' ? (
        <form
          className="form"
          noValidate
          aria-label="Add the entry to the waiting list"
          onSubmit={(event) => {
            event.preventDefault();
            doWait();
          }}
        >
          <SelectField
            label="Wait for division"
            value={waitDivisionId}
            onChange={setWaitDivisionId}
            options={divisions.map((d) => ({ value: d.id, label: placesUsed(d) }))}
            placeholder="Any division of the season"
            hint="A team waits only where no place is free. It keeps its order, holds no place and owes nothing."
          />
          <CommandButton type="submit" variant="secondary" busy={wait.isProcessing}>
            Add to the waiting list
          </CommandButton>
        </form>
      ) : null}
      {mode === 'reject' || mode === 'withdraw' ? (
        <form
          className="form"
          noValidate
          aria-label={mode === 'reject' ? 'Decline the entry' : 'Withdraw the entry'}
          onSubmit={(event) => {
            event.preventDefault();
            doReasoned(mode === 'reject' ? 'reject' : 'withdraw');
          }}
        >
          <GamesAhead entryId={entry.id} />
          <TextAreaField
            label="Reason"
            required
            value={reasons[mode === 'reject' ? 'reject' : 'withdraw']}
            onChange={(value) =>
              setReasons((current) => ({
                ...current,
                [mode === 'reject' ? 'reject' : 'withdraw']: value,
              }))
            }
            error={error}
          />
          <CommandButton
            type="submit"
            variant="secondary"
            busy={mode === 'reject' ? reject.isProcessing : withdraw.isProcessing}
          >
            {mode === 'reject' ? 'Decline the entry' : 'Withdraw the entry'}
          </CommandButton>
        </form>
      ) : null}
      {success ? (
        <SuccessNote>
          {last === 'approve' && success.status === 'waiting'
            ? 'The division is full: the team is now waiting'
            : `Entry ${plainWords(success.status)}`}
        </SuccessNote>
      ) : null}
      {/* SPK-COMP-006 (QA M-5): the move to waiting changes no money; staff are told what stays. */}
      {success?.status === 'waiting' && heldByPlayers(success) ? (
        <p className="caption" role="status">
          {heldByPlayers(success)}
        </p>
      ) : null}
      <CommandError
        error={failure}
        onRetry={
          last
            ? () =>
                last === 'approve' ? doApprove() : last === 'wait' ? doWait() : doReasoned(last)
            : undefined
        }
        onReload={onReload}
      />
    </div>
  );
}

/**
 * SPK-COMP-006 (QA M-5): what the players of a team just moved to waiting still hold, as the
 * command answered it (counts only). Null when they hold nothing or it could not be read.
 */
function heldByPlayers(entry: TeamEntry): string | null {
  const held = entry.playerCommitments;
  if (!held || held.confirmedRegistrations + held.uniformOrders === 0) return null;
  const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;
  return `Players of this team hold ${count(held.confirmedRegistrations, 'confirmed registration')} and ${count(held.uniformOrders, 'uniform order')}. Nothing was refunded or canceled: finance has been asked to decide what happens to them.`;
}

function EntryRow({ entry, divisions }: { entry: TeamEntry; divisions: readonly Division[] }) {
  const approval = TEAM_ENTRY_STATUS[entry.status];
  const eligibility = ENTRY_ELIGIBILITY[entry.eligibilityStatus];
  const division = divisions.find((d) => d.id === entry.divisionId);
  const waitingFor = divisions.find((d) => d.id === entry.waitingDivisionId);
  const missingPlayers = Math.max(0, entry.rosterMin - entry.rosterCount);
  const renames = usePermissions().isPermitted(MANAGE_TEAM_ACTION) !== false;
  const [renaming, setRenaming] = useState(false);
  const [renamed, setRenamed] = useState<string | null>(null);
  return (
    <li aria-labelledby={`entry-${entry.id}`}>
      <div className="row-text">
        <span className="row-title" id={`entry-${entry.id}`}>
          {entry.teamName}
        </span>
        <span className="caption">
          Applied {formatInstant(entry.appliedAt)} ·{' '}
          {division ? division.name : 'Not placed in a division'}
          {entry.renewedFromEntryId
            ? ` · renewal of entry ${shortRef(entry.renewedFromEntryId)}`
            : ''}
        </span>
        <dl className="facets" aria-label="Entry facets">
          <div>
            <dt>Approval</dt>
            <dd>
              <StatusBadge tone={approval.tone} label={`Entry ${approval.label}`} />
            </dd>
          </div>
          <div>
            <dt>Financial status</dt>
            <dd>
              <FinancialFacet entryId={entry.id} />
            </dd>
          </div>
          <div>
            <dt>Roster completion</dt>
            <dd>
              <StatusBadge
                tone={entry.rosterComplete ? 'success' : 'warning'}
                label={entry.rosterComplete ? 'Roster complete' : 'Roster incomplete'}
              />{' '}
              <span className="caption">
                {entry.rosterCount} players (rule set {entry.rosterMin} to {entry.rosterMax})
              </span>
            </dd>
          </div>
          <div>
            <dt>Competition eligibility</dt>
            <dd>
              <StatusBadge tone={eligibility.tone} label={eligibility.label} />
            </dd>
          </div>
        </dl>
        {!entry.rosterComplete && missingPlayers > 0 ? (
          <span>
            Missing: {missingPlayers} more {missingPlayers === 1 ? 'player' : 'players'}. Resolved
            by the team&apos;s captain, or league administration on the roster.
          </span>
        ) : null}
        {entry.rosterCount > entry.rosterMax ? (
          <span>Over the roster maximum by {entry.rosterCount - entry.rosterMax}.</span>
        ) : null}
        <ReasonList reasons={entry.eligibilityReasons} label="What is missing" />
        {entry.status === 'waiting' ? (
          <span>
            Waiting since {formatInstant(entry.waitingSince)} for{' '}
            {waitingFor ? `division ${waitingFor.name}` : 'any division of the season'}. The team
            holds no place and owes nothing; its place in the order is in the waiting list above.
          </span>
        ) : null}
        {entry.rejectionReason ? <span>Declined: {entry.rejectionReason}</span> : null}
        {entry.withdrawalReason ? <span>Withdrawn: {entry.withdrawalReason}</span> : null}
        {entry.status === 'approved' ? <TeamFee entry={entry} /> : null}
        <span className="actions-row">
          <Link to={`/teams/entries/${entry.id}/roster`}>Roster</Link>
          {renames && !renaming ? (
            <Button
              variant="secondary"
              className="button-sm"
              aria-label={`Rename ${entry.teamName}`}
              onClick={() => {
                setRenamed(null);
                setRenaming(true);
              }}
            >
              Rename team
            </Button>
          ) : null}
        </span>
        {renaming ? (
          <RenameTeam
            teamId={entry.teamId}
            onDone={(name) => {
              setRenaming(false);
              setRenamed(name);
            }}
          />
        ) : null}
        {renamed ? <SuccessNote>{`The team is now called ${renamed}`}</SuccessNote> : null}
      </div>
      <EntryActions entry={entry} divisions={divisions} />
    </li>
  );
}

export function TeamEntryReviewScreen() {
  const { seasonId = '' } = useParams();
  // The applications a count elsewhere stands for open filtered (`?show=applied`).
  const [params] = useSearchParams();
  const shown = params.get('show') ?? '';
  const [status, setStatus] = useState(shown in TEAM_ENTRY_STATUS ? shown : '');
  const [divisionId, setDivisionId] = useState('');
  // `?add=team` (from the season's page) opens the form that enters a team.
  const [adding, setAdding] = useState(params.get('add') === 'team');
  const adds = usePermissions().isPermitted(CREATE_ENTRY_ACTION) !== false;
  const season = useApiQuery({ path: '/seasons/{id}', request: { path: { id: seasonId } } });
  const over = season.data?.status === 'completed' || season.data?.status === 'archived';
  const divisions = useApiQuery({ path: '/divisions', request: { query: { seasonId } } });
  const entries = useApiQuery({
    path: '/team-entries',
    request: {
      query: {
        seasonId,
        ...(status ? { status: status as EntryStatus } : {}),
        ...(divisionId ? { divisionId } : {}),
      },
    },
  });
  return (
    <section aria-labelledby="entries-title" className="compete">
      <CompeteHeader
        eyebrow={<SeasonEyebrow seasonId={seasonId} extra="Teams and placement" />}
        title="Team entries"
        titleId="entries-title"
        intro="Approve or decline the teams that applied for this season. Eligibility is evaluated by the service and every reason is shown."
        actions={
          adds && !over && !adding ? (
            <Button onClick={() => setAdding(true)}>Add a team</Button>
          ) : null
        }
      />
      <SeasonLinks seasonId={seasonId} />
      <Toolbar>
        <SelectField
          label="Approval"
          value={status}
          onChange={setStatus}
          options={Object.entries(TEAM_ENTRY_STATUS).map(([value, b]) => ({
            value,
            label: b.label,
          }))}
          placeholder="All"
        />
        <SelectField
          label="Division"
          value={divisionId}
          onChange={setDivisionId}
          options={(divisions.data ?? []).map((d) => ({ value: d.id, label: d.name }))}
          placeholder="All divisions"
        />
      </Toolbar>
      {adding && adds && !over ? (
        <AddTeamForm
          seasonId={seasonId}
          divisions={divisions.data ?? []}
          onClose={() => setAdding(false)}
        />
      ) : null}
      <WaitingListPanel seasonId={seasonId} actions />
      <QueryBoundary
        query={entries}
        label="team entries"
        isEmpty={(data) => data.length === 0}
        empty={{
          title: 'No entries',
          description:
            'Team entries for this season appear here when captains apply or staff enter a team.',
        }}
        unavailableOffline={['approving, declining or withdrawing entries']}
      >
        {(data) => (
          <ul className="list" aria-label="Team entries">
            {data.map((entry) => (
              <EntryRow key={entry.id} entry={entry} divisions={divisions.data ?? []} />
            ))}
          </ul>
        )}
      </QueryBoundary>
    </section>
  );
}
