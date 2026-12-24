/**
 * Today's lists for paper (§4.15, SPK-ENTRY-001, SPK-ENTRY-004, §4.14): with the Wi-Fi down the
 * desk can only open families it already opened, so it prints the day before the doors open. One
 * sheet per session of the day (`GET /v1/attendance/day-sheet`, one audited read each): who is
 * expected, whom to phone, whether there is a care note, and boxes for the times in and out.
 *
 * A birth date and the text of a care note are never on it, and it says it must be destroyed at the
 * end of the day. The box for who collected a child is there only while the organization checks
 * pickup (DEC-075).
 */
import type { Schema } from '@sportspark/api-client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApiQuery } from '../../api/useApiQuery';
import { LoadingFacilities } from '../../features/operations/LoadingFacilities';
import { ARRIVAL_TABS, AreaTabs } from '../../features/operations/AreaTabs';
import { useOperatingFacility } from '../../features/operations/context';
import { ChooseFacility } from '../../features/operations/feedback';
import { formatClock, formatInstant } from '../../features/operations/format';
import {
  sessionTitle,
  useTodaySessions,
  type FacilitySession,
} from '../../features/operations/sessions';
import { useSupervisedPickup } from '../../features/operations/supervised-pickup';
import { useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { LoadMore } from '../../ui/LoadMore';
import { PageHeader } from '../../ui/Page';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { sessionPlace } from './SessionsNow';
import './arrival.css';

type DaySheet = Schema<'SessionDaySheet'>;

/** Blank lines at the end of each sheet, for somebody who is not on it. */
const SPARE_ROWS = 3;

export function PrintSheetsScreen() {
  const facility = useOperatingFacility();
  return (
    <section aria-labelledby="print-title" className="ops-screen">
      <div className="no-print">
        <PageHeader
          eyebrow="Operate · Arrival and attendance"
          title="Print today's lists"
          titleId="print-title"
        />
        <AreaTabs label="Arrival and attendance screens" tabs={ARRIVAL_TABS} />
      </div>
      {facility.facilityId && facility.zoneSettled ? (
        <DayLists
          facilityId={facility.facilityId}
          facilityName={facility.name}
          timezone={facility.timezone}
          window={facility.window}
        />
      ) : facility.loading || facility.facilityId ? (
        <LoadingFacilities />
      ) : (
        <ChooseFacility purpose="print today's lists" />
      )}
    </section>
  );
}

function DayLists({
  facilityId,
  facilityName,
  timezone,
  window: day,
}: {
  facilityId: string;
  facilityName: string | null;
  timezone: string | null;
  window: { start: string; end: string } | null;
}) {
  const sessions = useTodaySessions({ facilityId, window: day });
  const now = useNow(60_000);
  const [left, setLeft] = useState<Record<string, boolean>>({});
  /** Per session: its list was read, or could not be. */
  const [ready, setReady] = useState<Record<string, boolean>>({});
  const settle = useCallback(
    (sessionId: string, ok: boolean) =>
      setReady((prev) => (prev[sessionId] === ok ? prev : { ...prev, [sessionId]: ok })),
    [],
  );
  const list = useMemo(
    () =>
      [...(sessions.data ?? [])].sort((a, b) => a.scheduledStart.localeCompare(b.scheduledStart)),
    [sessions.data],
  );
  // A session that is over is left out until the desk asks for it.
  const isLeftOut = (s: FacilitySession) => left[s.sessionId] ?? new Date(s.scheduledEnd) <= now;
  const chosen = list.filter((s) => !isLeftOut(s));
  const waiting = chosen.filter((s) => ready[s.sessionId] === undefined).length;
  const missing = chosen.filter((s) => ready[s.sessionId] === false).length;
  return (
    <>
      <div className="ops-section no-print">
        <p>
          Print these before the doors open and keep them at the desk. If the Wi-Fi drops, write the
          times on the sheet and enter them here later.
        </p>
        <QueryBoundary
          query={sessions}
          label="today's sessions"
          isEmpty={(data) => data.length === 0}
          empty={{ title: 'No sessions today', description: 'There is nothing to print.' }}
        >
          {() => (
            <fieldset className="ops-fieldset">
              <legend>Sessions to print</legend>
              {list.map((s) => (
                <label key={s.sessionId} className="ops-check">
                  <input
                    type="checkbox"
                    checked={!isLeftOut(s)}
                    onChange={(e) =>
                      setLeft((prev) => ({ ...prev, [s.sessionId]: !e.target.checked }))
                    }
                  />
                  {formatClock(s.scheduledStart, s.timezone ?? timezone)} · {sessionTitle(s)}
                </label>
              ))}
            </fieldset>
          )}
        </QueryBoundary>
        <LoadMore pages={sessions} label="sessions" />
        <div className="ops-actions">
          <Button
            disabled={chosen.length === 0 || waiting > 0 || missing > 0}
            onClick={() => window.print()}
          >
            <Icon name="print" size={18} />
            {chosen.length === 1 ? 'Print 1 sheet' : `Print ${chosen.length} sheets`}
          </Button>
          {missing > 0 ? (
            <span role="alert">
              {missing === 1 ? 'One sheet' : `${missing} sheets`} could not load. Try it again below
              or leave it out.
            </span>
          ) : waiting > 0 ? (
            <span className="caption" role="status">
              Reading the lists…
            </span>
          ) : null}
        </div>
        <p className="caption">
          The lists hold family phone numbers. Reading them is recorded in the audit log.
        </p>
      </div>
      {chosen.map((s) => (
        <SessionSheet
          key={s.sessionId}
          session={s}
          facilityName={facilityName}
          timezone={s.timezone ?? timezone}
          onSettled={settle}
        />
      ))}
    </>
  );
}

function SessionSheet({
  session,
  facilityName,
  timezone,
  onSettled,
}: {
  session: FacilitySession;
  facilityName: string | null;
  timezone: string | null;
  onSettled: (sessionId: string, ok: boolean) => void;
}) {
  const sheet = useApiQuery({
    path: '/attendance/day-sheet',
    request: { query: { offeringId: session.offeringId, sessionId: session.sessionId } },
    staleTime: 60_000,
  });
  const settled = sheet.data ? true : sheet.error ? false : null;
  useEffect(() => {
    if (settled !== null) onSettled(session.sessionId, settled);
  }, [session.sessionId, settled, onSettled]);
  const title = sessionTitle(session);
  if (!sheet.data) {
    return (
      <div className="ops-section no-print">
        {sheet.error ? (
          <>
            <h3>{title}</h3>
            <StateView variant="error" error={sheet.error} onRetry={() => void sheet.refetch()} />
          </>
        ) : (
          <StateView variant="loading" label={title} />
        )}
      </div>
    );
  }
  const place = sessionPlace(session);
  return (
    <section className="paper-sheet" aria-label={`Sheet: ${title}`}>
      <h3>{title}</h3>
      <p>
        {facilityName ? `${facilityName} · ` : ''}
        {formatInstant(session.scheduledStart, timezone)} to{' '}
        {formatClock(session.scheduledEnd, timezone)}
        {place ? ` · ${place}` : ''}
      </p>
      <SheetTable sheet={sheet.data} title={title} />
      <p>
        Expected: {sheet.data.people.length} · Printed {formatInstant(sheet.data.readAt, timezone)}
      </p>
      <p className="paper-foot">
        Keep this sheet at the desk, out of sight of visitors. Destroy it at the end of the day.
      </p>
    </section>
  );
}

function SheetTable({ sheet, title }: { sheet: DaySheet; title: string }) {
  const pickup = useSupervisedPickup();
  const care = sheet.people.some((p) => p.hasCareNote !== null);
  const columns = 4 + (care ? 1 : 0) + (pickup ? 1 : 0);
  return (
    <div className="paper-scroll">
      <table aria-label={`Expected in ${title}`}>
        <thead>
          <tr>
            <th scope="col">Name</th>
            {care ? <th scope="col">Care note</th> : null}
            <th scope="col">Phone</th>
            <th scope="col">In</th>
            <th scope="col">Out</th>
            {pickup ? <th scope="col">Collected by (name and signature)</th> : null}
          </tr>
        </thead>
        <tbody>
          {sheet.people.map((p) => (
            <tr key={p.personId}>
              <th scope="row">
                {p.displayName}
                {p.kind === 'adult' ? ' (adult)' : ''}
              </th>
              {care ? <td>{p.hasCareNote ? 'Yes, ask the desk' : ''}</td> : null}
              <td>
                {p.phones.length === 0
                  ? 'No number on file'
                  : p.phones.map((n) => (
                      <span key={`${n.relation}-${n.phone}`} className="paper-phone">
                        {n.phone}
                        {n.relation === 'participant' ? '' : ` ${n.name}`}
                      </span>
                    ))}
              </td>
              <td className="paper-blank" />
              <td className="paper-blank" />
              {pickup ? <td className="paper-blank paper-sign" /> : null}
            </tr>
          ))}
          {Array.from({ length: SPARE_ROWS }, (_, i) => (
            <tr key={`spare-${i}`} aria-hidden="true">
              {Array.from({ length: columns }, (_, c) => (
                <td key={c} className="paper-blank" />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
