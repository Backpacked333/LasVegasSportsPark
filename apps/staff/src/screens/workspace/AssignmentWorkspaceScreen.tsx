/**
 * SCR-W-02 Assignment offer and response, and SCR-W-03 Activity detail for staff (SPK-UX-007,
 * SPK-STAFF-002, SPK-STAFF-003, SPK-AT-012, SPK-COMP-005, SPK-READY-001 to SPK-READY-004,
 * SPK-COMMS-005), usable on a phone beside a field.
 *
 * - Accept, decline (optional reason) and withdraw (reason required) appear only when the API
 *   lists them in `availableActions`; each sends the expected revision and its own idempotency
 *   key. An overlap with another accepted assignment is the API's refusal, shown with its code.
 *   Offline, responding is disabled and the offer stays visible with its age.
 * - Activity detail shows only what the workspace may see: time, role, team names, and for a
 *   fixture the readiness explanation (`GET /v1/fixtures/{id}/readiness`: checks, issues with
 *   the responsible role and required action, and roster counts per side, never player personal
 *   details). Material changes come from the viewer's notices about this activity, old and new.
 *   The overall status is the dashboard's effective readiness (`features/competition/readiness`,
 *   as on SCR-S-10; SPK-READY-002): offline, after a failed refresh, or older than the configured
 *   stale threshold a "ready" answer reads "Unknown or stale evidence" with the reason, and
 *   "Re-evaluate" asks the API again (busy while it evaluates, disabled offline).
 * - An accepted official of a fixture sees the field-limited player list (MatchSheet.tsx,
 *   `GET /v1/fixtures/{id}/match-sheet`: names, numbers, playing status and team roles only).
 * - The API gives no respond-by deadline on an offer (offer deadlines are DEC-011), so none is
 *   shown.
 */
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { READINESS_STATUS } from '../../features/competition/labels';
import { effectiveReadiness } from '../../features/competition/readiness';
import { activityFromAssignment } from '../../features/operations/activity';
import { CommandError, CommandSuccess } from '../../features/operations/feedback';
import { TextAreaField, fieldErrorsOf } from '../../features/operations/fields';
import {
  formatClock,
  formatInstant,
  formatRange,
  humanize,
} from '../../features/operations/format';
import { FEE_STATUS } from '../../features/operations/labels';
import { codeLabel } from '../../ui/codes';
import { useApp, useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { Icon, type IconName } from '../../ui/Icon';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { StatusBadge, type StatusTone } from '../../ui/StatusBadge';
import { MY_ASSIGNMENTS_KEY, MyAssignmentPage, type WorkspaceAssignment } from './MyAssignment';
import { MatchSheetPlayers } from './MatchSheet';
import { ASSIGNMENT_BADGE, activityZone } from './WorkspaceScreen';
import { GlassCard } from '../../ui/glass/GlassCard';

export function AssignmentWorkspaceScreen() {
  return (
    <MyAssignmentPage
      title={(item) => item?.activity.title ?? 'Assignment'}
      unavailableOffline={['accepting, declining and withdrawing']}
    >
      {(item) => (
        <>
          <OfferAndResponse item={item} />
          <WorkspaceLinks item={item} />
          <ActivityDetail item={item} />
        </>
      )}
    </MyAssignmentPage>
  );
}

function OfferAndResponse({ item }: { item: WorkspaceAssignment }) {
  const { online } = useApp();
  const queryClient = useQueryClient();
  const a = item.assignment;
  const invalidate = [MY_ASSIGNMENTS_KEY];
  const accept = useApiCommand('post', '/assignments/{id}/accept', { invalidate });
  const decline = useApiCommand('post', '/assignments/{id}/decline', { invalidate });
  const withdraw = useApiCommand('post', '/assignments/{id}/withdraw', { invalidate });
  const [mode, setMode] = useState<'decline' | 'withdraw' | null>(null);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const badge = ASSIGNMENT_BADGE[a.status];
  const zone = activityZone(item);
  const can = (action: string) => item.availableActions.includes(action);
  const path = { id: a.id };
  const error = accept.error ?? decline.error ?? withdraw.error;
  const reload = () => {
    accept.reset();
    decline.reset();
    withdraw.reset();
    void queryClient.invalidateQueries({ queryKey: MY_ASSIGNMENTS_KEY });
  };
  const confirm = () => {
    if (mode === 'withdraw' && !reason.trim()) {
      setMissing(true);
      return;
    }
    setMissing(false);
    const body = {
      expectedRevision: a.revision,
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    };
    if (mode === 'decline') void decline.submit({ path, body }).catch(() => undefined);
    if (mode === 'withdraw') {
      void withdraw
        .submit({ path, body: { ...body, reason: reason.trim() } })
        .catch(() => undefined);
    }
  };
  const outcome = accept.data ?? decline.data ?? withdraw.data;
  return (
    <GlassCard tone="night" className="ws-hero" aria-labelledby="offer-title">
      <div className="ws-hero-top">
        <h3 id="offer-title">
          {humanize(a.role)}
          {a.slot > 1 ? `, slot ${a.slot}` : ''}
        </h3>
        <StatusBadge tone={badge.tone} label={badge.label} />
      </div>
      <div className="ws-hero-time" aria-hidden="true">
        <span className="ws-hero-clock">
          {formatClock(a.scheduledStart, zone)}–{formatClock(a.scheduledEnd, zone)}
        </span>
        {item.activity.facility?.name ? (
          <span className="ws-hero-place">
            <Icon name="location_on" size={18} />
            {item.activity.facility.name}
          </span>
        ) : null}
      </div>
      <p>{formatRange(a.scheduledStart, a.scheduledEnd, zone)}</p>
      <p className="caption">
        You are held until {formatInstant(a.committedUntil, zone)} including {a.turnaroundMinutes}{' '}
        minutes of turnaround.
        {a.engagement !== 'regular'
          ? ` ${humanize(a.engagement)} work: your access ${a.access.until ? `ends ${formatInstant(a.access.until, zone)}` : 'is time-bounded'}.`
          : ''}
      </p>
      {a.declineReason ? <p className="caption">Declined: {a.declineReason}</p> : null}
      {a.withdrawnReason ? <p className="caption">Withdrawn: {a.withdrawnReason}</p> : null}
      {online ? (
        <div className="ops-actions ws-hero-actions">
          {can('accept') ? (
            <Button
              busy={accept.isProcessing}
              onClick={() =>
                void accept
                  .submit({ path, body: { expectedRevision: a.revision } })
                  .catch(() => undefined)
              }
            >
              Accept
            </Button>
          ) : null}
          {can('decline') ? (
            <Button variant="secondary" onClick={() => setMode('decline')}>
              Decline
            </Button>
          ) : null}
          {can('withdraw') ? (
            <Button variant="secondary" onClick={() => setMode('withdraw')}>
              Withdraw
            </Button>
          ) : null}
        </div>
      ) : item.availableActions.some((x) => ['accept', 'decline', 'withdraw'].includes(x)) ? (
        <p className="caption">Responding needs a connection. The offer stays here.</p>
      ) : null}
      {mode && online ? (
        <form
          className="ops-form ws-hero-form"
          aria-label={mode === 'decline' ? 'Decline this offer' : 'Withdraw from this assignment'}
          onSubmit={(event) => {
            event.preventDefault();
            confirm();
          }}
        >
          <TextAreaField
            label={mode === 'decline' ? 'Reason (optional)' : 'Reason for withdrawing'}
            value={reason}
            onChange={setReason}
            required={mode === 'withdraw'}
            hint={
              mode === 'withdraw' ? 'The organiser is told so the slot can be covered.' : undefined
            }
            error={missing ? 'A reason is required.' : fieldErrorsOf(withdraw.error).reason}
          />
          <div className="ops-actions">
            <Button type="submit" busy={decline.isProcessing || withdraw.isProcessing}>
              {mode === 'decline' ? 'Confirm decline' : 'Confirm withdrawal'}
            </Button>
            <Button variant="secondary" onClick={() => setMode(null)}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
      {error ? (
        <div className="ws-hero-feedback">
          <CommandError error={error} onReload={reload} subject="This assignment" />
        </div>
      ) : null}
      {outcome ? (
        <div className="ws-hero-feedback">
          <CommandSuccess label={ASSIGNMENT_BADGE[outcome.assignment.status].label} />
        </div>
      ) : null}
    </GlassCard>
  );
}

const READINESS_TONE: Record<'ready' | 'warning' | 'unknown' | 'blocked', StatusTone> = {
  ready: 'success',
  warning: 'warning',
  unknown: 'neutral',
  blocked: 'danger',
};

function ActivityDetail({ item }: { item: WorkspaceAssignment }) {
  const { online, services } = useApp();
  const now = useNow();
  const a = item.assignment;
  const isFixture = item.activity.targetType === 'fixture';
  const home = item.activity.participants.find((p) => p.side === 'home');
  const away = item.activity.participants.find((p) => p.side === 'away');
  const sides = home && away ? [home.name, away.name] : [];
  const readiness = useApiQuery({
    path: '/fixtures/{id}/readiness',
    request: { path: { id: item.activity.targetId } },
    enabled: isFixture,
  });
  const inbox = useApiQuery({ path: '/me/inbox', request: { query: { limit: 50 } } });
  const ids = new Set([item.activity.targetId, a.schedulingEventId].filter(Boolean));
  const changes = (inbox.data?.items ?? []).filter(
    (n) => n.subject && ids.has(n.subject.id) && (n.detailsBefore || n.detailsAfter),
  );
  return (
    <section className="ops-section ws-activity" aria-labelledby="activity-title">
      <h3 id="activity-title">Activity</h3>
      {sides.length === 2 ? (
        <div className="ws-matchup" aria-hidden="true">
          <span>{sides[0]}</span>
          <span className="ws-matchup-v">v</span>
          <span>{sides[1]}</span>
        </div>
      ) : null}
      {item.activity.participants.length > 0 ? (
        <p className={sides.length === 2 ? 'caption' : undefined}>
          {item.activity.participants
            .map((p) => `${p.name}${p.side ? ` (${p.side})` : ''}`)
            .join(' v ')}
        </p>
      ) : null}
      {isFixture ? (
        <QueryBoundary
          query={readiness}
          label="readiness"
          agePrefix="Readiness as of"
          empty={{ title: '', description: '' }}
        >
          {(r) => {
            // SPK-READY-002: unknown or stale evidence is never shown as ready.
            const effective = effectiveReadiness(r, {
              now,
              staleThresholdMs: services.config.staleDataThresholdMs,
              offline: !online,
              refreshFailed: readiness.error !== null,
            });
            const overall = READINESS_STATUS[effective.status];
            return (
              <div>
                <div className="ops-actions">
                  <span data-testid="readiness-overall">
                    <StatusBadge tone={overall.tone} label={`Readiness: ${overall.label}`} />
                  </span>
                  <Button
                    variant="secondary"
                    busy={readiness.fetchStatus === 'fetching'}
                    disabled={!online}
                    onClick={() => void readiness.refetch()}
                  >
                    Re-evaluate
                  </Button>
                </div>
                {readiness.fetchStatus === 'fetching' ? (
                  <p className="caption" role="status">
                    Re-evaluating readiness…
                  </p>
                ) : null}
                {effective.downgradeReason ? <p role="note">{effective.downgradeReason}</p> : null}
                <p className="caption">
                  Evaluated {formatInstant(r.evaluatedAt, activityZone(item))}.
                </p>
                <ul className="ws-checks" aria-label="Readiness checks">
                  {r.checks.map((c) => (
                    <li key={c.name}>
                      <StatusBadge
                        tone={READINESS_TONE[c.status]}
                        label={`${codeLabel(c.name)}: ${humanize(c.status)}`}
                      />
                      {c.issueCount > 0 ? ` (${c.issueCount})` : ''}
                    </li>
                  ))}
                </ul>
                {r.issues.length > 0 ? (
                  <ul className="ops-history" aria-label="Readiness issues">
                    {r.issues.map((issue) => (
                      <li key={`${issue.code}-${issue.source.id ?? ''}`}>
                        {issue.message}{' '}
                        <span className="caption">
                          ({humanize(issue.responsibleRole)}: {humanize(issue.requiredAction)})
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                <ul className="ops-history" aria-label="Sides">
                  {r.sides.map((s) => (
                    <li key={s.teamEntryId}>
                      {s.teamName}: {s.eligiblePlayers} eligible of {s.rosterSize} on the roster
                      {s.unknownPlayers > 0
                        ? `, ${s.unknownPlayers} not yet known`
                        : ''} (minimum {s.minimumPlayers})
                    </li>
                  ))}
                </ul>
              </div>
            );
          }}
        </QueryBoundary>
      ) : null}
      {isFixture &&
      a.kind === 'official' &&
      (a.status === 'accepted' || a.status === 'completed') ? (
        <MatchSheetPlayers fixtureId={item.activity.targetId} />
      ) : null}
      {changes.length > 0 ? (
        <div>
          <h4>Changes to this activity</h4>
          <ul className="ops-history" aria-label="Changes to this activity">
            {changes.map((n) => (
              <li key={n.attemptId}>
                {n.title}: was {summaryOf(n.detailsBefore, activityZone(item))}, now{' '}
                {summaryOf(n.detailsAfter, activityZone(item))}
                {n.supersededByNotificationId ? ' (replaced by a newer update)' : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {item.fee ? (
        <p>
          Fee:{' '}
          <StatusBadge
            tone={FEE_STATUS[item.fee.status].tone}
            label={FEE_STATUS[item.fee.status].label}
          />
        </p>
      ) : null}
    </section>
  );
}

/**
 * A notice's old or new details in words (SPK-COMMS-005, SPK-UX-010; tour issue 3-1): the
 * facility-local `summary` an assignment notice carries, else a schedule notice's event details
 * (`EventDetails`: start and end in the event's own zone, the spaces by name, "canceled"). Never
 * the raw fields: ids and UTC instants are not for the screen. Anything else is "not stated".
 */
export function summaryOf(details: Record<string, unknown> | null, zone?: string | null): string {
  if (!details) return 'not stated';
  if (typeof details.summary === 'string') return details.summary;
  const start = details.scheduledStart;
  const end = details.scheduledEnd;
  if (typeof start !== 'string' || typeof end !== 'string') return 'not stated';
  const timezone = typeof details.timezone === 'string' ? details.timezone : (zone ?? null);
  const resources = Array.isArray(details.resources) ? details.resources : [];
  const where = resources
    .map((r) => (r && typeof r === 'object' ? (r as { name?: unknown }).name : null))
    .filter((name): name is string => typeof name === 'string' && name.length > 0)
    .join(', ');
  const when = formatRange(start, end, timezone);
  const text = where ? `${when} at ${where}` : when;
  return details.status === 'canceled' ? `${text} (canceled)` : text;
}

/** Navigation to the other workspace screens for this assignment; each screen asks the API. */
function WorkspaceLinks({ item }: { item: WorkspaceAssignment }) {
  const a = item.assignment;
  const base = `/workspace/assignments/${a.id}`;
  const working = a.status === 'accepted' || a.status === 'completed';
  const activity = activityFromAssignment(a);
  return (
    <nav className="ops-section ws-tools" aria-label="For this assignment">
      <h3>For this assignment</h3>
      {!working ? (
        <StateView
          variant="empty"
          title="Nothing to record yet"
          description="Attendance, match reports and release open once you have accepted the assignment."
        />
      ) : (
        <ul className="ws-tiles">
          {activity ? (
            <Tile to={`${base}/attendance`} icon="fact_check" note="Present, late, absent">
              Record attendance
            </Tile>
          ) : null}
          {a.targetType === 'fixture' && a.kind === 'official' ? (
            <Tile to={`${base}/report`} icon="scoreboard" note="Score, cards, incidents" primary>
              Match report
            </Tile>
          ) : null}
          {a.targetType === 'session' && a.kind === 'coach' ? (
            <Tile to={`${base}/release`} icon="family_restroom" note="Needs a connection">
              Supervised release
            </Tile>
          ) : null}
          <Tile to={`${base}/message`} icon="chat" note="Not offered yet">
            Message participants
          </Tile>
          {item.availableActions.includes('submit_fee') || item.fee ? (
            <Tile to="/workspace/fees" icon="payments" note="Submit hours or a fee">
              Hours and fees
            </Tile>
          ) : null}
        </ul>
      )}
    </nav>
  );
}

/**
 * A big field-side tile (SPK-UX-007): the link's name is only its label, so the note beside it is
 * extra text, and the whole tile is the target.
 */
function Tile({
  to,
  icon,
  note,
  primary,
  children,
}: {
  to: string;
  icon: IconName;
  note: string;
  primary?: boolean;
  children: string;
}) {
  return (
    <li className="ws-tile" data-primary={primary || undefined}>
      <Icon name={icon} size={26} />
      <Link to={to}>{children}</Link>
      <span className="caption">{note}</span>
    </li>
  );
}
