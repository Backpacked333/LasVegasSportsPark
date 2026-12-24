/**
 * Injuries for the front desk (SPK-DISC-001, SPK-DISC-004, SPK-COMMS-004, §4.14): which child was
 * hurt in the last week, how serious it is, and whether anybody has reached the family by phone.
 *
 * - `GET /v1/injury-notices` gives the limited form only: the coach's private note, the signs seen
 *   and any evidence stay with the managers, and are not in this answer at all.
 * - Opening one shows how far the message to the family got (never "told" for a message nobody
 *   opened), the family's numbers while the activity's day lasts (audited), and the calls made. An
 *   answered call takes "Phone the family" off Today; a call nobody answered does not.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useApiQuery } from '../../api/useApiQuery';
import { ARRIVAL_TABS, AreaTabs } from '../../features/operations/AreaTabs';
import { useOperatingFacility } from '../../features/operations/context';
import {
  FamilyCallLog,
  FamilyContactList,
  FamilyNoticeState,
  type PersonToCall,
} from '../../features/operations/FamilyContacts';
import { ChooseFacility } from '../../features/operations/feedback';
import { formatInstant } from '../../features/operations/format';
import { sessionActivity, useTodaySessions } from '../../features/operations/sessions';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { PageHeader } from '../../ui/Page';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import './arrival.css';

type InjuryNotice = Schema<'InjuryNotice'>;

const SEVERITY = {
  low: { tone: 'neutral', label: 'Minor' },
  medium: { tone: 'warning', label: 'Medium' },
  high: { tone: 'danger', label: 'Serious' },
  critical: { tone: 'danger', label: 'Critical' },
} as const;

export function InjuriesScreen() {
  const facility = useOperatingFacility();
  return (
    <section aria-labelledby="injuries-title" className="ops-screen">
      <PageHeader
        eyebrow="Operate · Arrival and attendance"
        title="Injuries"
        titleId="injuries-title"
      />
      <AreaTabs label="Arrival and attendance screens" tabs={ARRIVAL_TABS} />
      {facility.facilityId ? (
        <InjuryList
          facilityId={facility.facilityId}
          timezone={facility.timezone}
          window={facility.window}
        />
      ) : facility.loading ? (
        <StateView variant="loading" label="your facilities" />
      ) : (
        <ChooseFacility purpose="see reported injuries" />
      )}
    </section>
  );
}

function InjuryList({
  facilityId,
  timezone,
  window,
}: {
  facilityId: string;
  timezone: string | null;
  window: { start: string; end: string } | null;
}) {
  const [params, setParams] = useSearchParams();
  const open = params.get('injury');
  const injuries = useApiQuery({
    path: '/injury-notices',
    request: { query: { facilityId } },
    refetchInterval: 60_000,
  });
  // The family first: whoever has not been reached stays on top, then the newest.
  const items = useMemo(
    () =>
      [...(injuries.data?.items ?? [])].sort(
        (a, b) =>
          Number(a.familyReachedAt !== null) - Number(b.familyReachedAt !== null) ||
          b.occurredAt.localeCompare(a.occurredAt),
      ),
    [injuries.data],
  );
  return (
    <div className="ops-section">
      <h3>Reported in the last 7 days</h3>
      <QueryBoundary
        query={injuries}
        label="reported injuries"
        isEmpty={(data) => data.items.length === 0}
        empty={{
          title: 'No injuries reported',
          description: 'A child’s injury appears here when a coach or a referee reports it.',
        }}
      >
        {() => (
          <ul className="list" aria-label="Reported injuries">
            {items.map((injury) => (
              <InjuryRow
                key={injury.incidentId}
                injury={injury}
                facilityId={facilityId}
                timezone={timezone}
                window={window}
                open={open === injury.incidentId}
                onToggle={() =>
                  setParams(open === injury.incidentId ? {} : { injury: injury.incidentId }, {
                    replace: true,
                  })
                }
              />
            ))}
          </ul>
        )}
      </QueryBoundary>
    </div>
  );
}

function InjuryRow({
  injury,
  facilityId,
  timezone,
  window,
  open,
  onToggle,
}: {
  injury: InjuryNotice;
  facilityId: string;
  timezone: string | null;
  window: { start: string; end: string } | null;
  open: boolean;
  onToggle: () => void;
}) {
  const name = injury.personDisplayName ?? 'Participant';
  const severity = SEVERITY[injury.severity];
  const answered = injury.familyContacts.find((c) => c.answered);
  const missed = injury.familyContacts.length;
  return (
    <li className="injury-row" aria-label={`${name}: ${injury.summary}`}>
      <div className="row-text">
        <span className="row-title">{name}</span>
        <span>{injury.summary}</span>
        <span className="caption">
          {formatInstant(injury.occurredAt, timezone)}
          {injury.reportedByName ? ` · reported by ${injury.reportedByName}` : ''}
        </span>
        <span className="injury-badges">
          <StatusBadge tone={severity.tone} label={severity.label} />
          <StatusBadge
            tone={answered ? 'success' : 'warning'}
            label={
              answered
                ? `${answered.contactedName} answered, ${formatInstant(answered.contactedAt, timezone)}`
                : missed > 0
                  ? `Phoned ${missed === 1 ? 'once' : `${missed} times`}, nobody answered yet`
                  : 'Nobody has phoned the family yet'
            }
          />
        </span>
      </div>
      <Button
        variant={answered ? 'secondary' : 'primary'}
        aria-expanded={open}
        aria-label={`${answered ? 'Details' : 'Phone the family'}: ${name}`}
        onClick={onToggle}
      >
        {open ? 'Close' : answered ? 'Details' : 'Phone the family'}
      </Button>
      {open ? (
        <InjuryDetail
          injury={injury}
          name={name}
          facilityId={facilityId}
          timezone={timezone}
          window={window}
        />
      ) : null}
    </li>
  );
}

function InjuryDetail({
  injury,
  name,
  facilityId,
  timezone,
  window,
}: {
  injury: InjuryNotice;
  name: string;
  facilityId: string;
  timezone: string | null;
  window: { start: string; end: string } | null;
}) {
  const { online } = useApp();
  const [called, setCalled] = useState<PersonToCall | null>(null);
  // The numbers are read against today's session, which the day's list names with its program.
  const sessions = useTodaySessions({ facilityId, window, enabled: injury.sessionId !== null });
  const session = sessions.data?.find((s) => s.sessionId === injury.sessionId) ?? null;
  return (
    <div className="injury-detail">
      {session ? (
        <FamilyContactList
          activity={sessionActivity(session)}
          personId={injury.personId}
          name={name}
          atDesk
          onCalled={setCalled}
        />
      ) : injury.sessionId && !online && !sessions.data ? (
        <p role="alert">Phone numbers need a connection. Use the printed day list.</p>
      ) : null}
      <p>
        <Link to={`/people/${injury.personId}/household`}>Open the family&rsquo;s record</Link>
      </p>
      <FamilyCallLog incidentId={injury.incidentId} called={called} />
      {injury.familyContacts.length > 0 ? (
        <>
          <h4>Calls</h4>
          <ul className="list" aria-label={`Calls to the family of ${name}`}>
            {injury.familyContacts.map((c) => (
              <li key={c.id}>
                {formatInstant(c.contactedAt, timezone)}: {c.contactedName}
                {c.relationship ? ` (${c.relationship})` : ''},{' '}
                {c.answered ? 'answered' : 'no answer'}
                {c.phonedBy ? ` · phoned by ${c.phonedBy}` : ''}
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <h4>Message to the family</h4>
      <FamilyNoticeState incidentId={injury.incidentId} />
    </div>
  );
}
