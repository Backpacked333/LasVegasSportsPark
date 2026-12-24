/**
 * SCR-S-28 Arrival scanner and selection (SPK-ENTRY-001 to SPK-ENTRY-004, SPK-ENTRY-006,
 * SPK-AT-015, §4.15, SPK-AT-018).
 *
 * - Scanning an opaque pass (`POST /v1/passes/scan`) opens a selection of the people and today's
 *   sessions; the scan records nobody (SPK-ENTRY-003). Nothing is preselected: staff tick exactly
 *   the people arriving and the sessions they attend, so a parent arriving with one of two children
 *   records only that child and that session (SPK-AT-015).
 * - Facility arrival (`POST /v1/visits`) and session check-in (`POST /v1/session-checkins`) are
 *   separate records and separate commands, each with its own idempotency key (§4.9); outcomes are
 *   shown per person (partial completion is permitted per person).
 * - Check-in issues are shown as the API states them (severity as text, message, next action); an
 *   unrelated balance blocks only when the API says it is blocking (SPK-ENTRY-004, DEC-056).
 * - Offline, arrivals for the scanned people are queued against that scan as the roster snapshot
 *   and synchronised once on reconnection (§4.15); check-in, payments, capacity, guardian changes,
 *   roster transfers and pickup permission need a connection. The snapshot is the scan's
 *   `scannedAt` (the service's time) and each queued arrival is dated on that clock too
 *   (`offline/clock.ts`).
 * - Visitor categories are the API's; which ones a facility uses is DEC-071 (pending).
 * - A person without a pass is looked up with the staff person search (`GET /v1/people`, as the
 *   viewer's role allows; PersonLookupArrival), then their arrival and check-in are recorded the
 *   same way, each chosen explicitly.
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { LoadingFacilities } from '../../features/operations/LoadingFacilities';
import { activityFromDetail, activitySearch } from '../../features/operations/activity';
import { ARRIVAL_TABS, AreaTabs } from '../../features/operations/AreaTabs';
import { useKeyedCommands } from '../../features/operations/commands';
import { useOperatingFacility } from '../../features/operations/context';
import { ChooseFacility, CommandError, CommandSuccess } from '../../features/operations/feedback';
import { CheckboxField, SelectField, TextField } from '../../features/operations/fields';
import { formatRange, humanize, initialsOf } from '../../features/operations/format';
import { CHECKIN_STATUS, VISITOR_CATEGORY_LABEL } from '../../features/operations/labels';
import { useOfflineQueue } from '../../features/operations/offline/OfflineQueueProvider';
import {
  OfflineQueueChip,
  OfflineQueueStatus,
} from '../../features/operations/offline/OfflineQueueStatus';
import { serviceClockOf, type ServiceClock } from '../../features/operations/offline/clock';
import type { RosterSnapshot } from '../../features/operations/offline/queue';
import { useSupervisedPickup } from '../../features/operations/supervised-pickup';
import { useApp, useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { Icon } from '../../ui/Icon';
import { LastUpdated } from '../../ui/LastUpdated';
import { PageHeader } from '../../ui/Page';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { CameraScanner } from './CameraScanner';
import { CareNotesFlag } from './CareNotesFlag';
import { CheckinOutcome } from './CheckinOutcome';
import './arrival.css';
import { PersonLookupArrival } from './PersonLookupArrival';
import { SessionsNow } from './SessionsNow';
import { GlassCard } from '../../ui/glass/GlassCard';
import { ErrorReference } from '../../ui/ErrorReference';

type PassScan = Schema<'PassScan'>;
type ScanPerson = Schema<'ScanPerson'>;
type ScanActivity = Schema<'ScanActivity'>;
type SessionCheckin = Schema<'SessionCheckin'>;
type RecordedVisits = Schema<'RecordedVisits'>;
type Category = keyof typeof VISITOR_CATEGORY_LABEL;

const CATEGORY_OPTIONS = (Object.keys(VISITOR_CATEGORY_LABEL) as Category[]).map((value) => ({
  value,
  label: VISITOR_CATEGORY_LABEL[value],
}));

const RELATION_LABEL: Record<ScanPerson['relation'], string> = {
  holder: 'Pass holder',
  household_member: 'Household member',
  dependent: 'Dependent',
};

function passErrorMessage(error: ApiError): string | null {
  if (error.isNotFound) return 'Pass not recognised. Check the reference or scan it again.';
  const details = error.details as { code?: unknown } | undefined;
  if (error.code === 'RESOURCE_CONFLICT' && details?.code === 'pass_revoked') {
    return 'This pass has been revoked. Ask the holder for their current pass.';
  }
  return null;
}

export function ArrivalScannerScreen() {
  const facility = useOperatingFacility();
  const { online, services } = useApp();
  const queue = useOfflineQueue();
  const [reference, setReference] = useState('');
  const [scan, setScan] = useState<{
    result: PassScan;
    snapshot: RosterSnapshot;
    clock: ServiceClock;
    at: Date;
  } | null>(null);
  const scanCommand = useApiCommand('post', '/passes/scan');
  const occupancy = useApiQuery({
    path: '/facilities/{id}/occupancy',
    request: { path: { id: facility.facilityId ?? '' } },
    enabled: facility.facilityId !== null,
  });

  const openSelection = (value: string = reference) => {
    if (!facility.facilityId || value.trim().length === 0) return;
    void scanCommand
      .submit({ body: { reference: value.trim(), facilityId: facility.facilityId } })
      .then((result) => {
        // The scan's time is the service's: arrivals queued against it are dated on that clock
        // too (offline/clock.ts), so a device clock that is off moves neither.
        const receivedAt = services.now();
        setScan({
          result,
          snapshot: queue.newSnapshot(result.scannedAt),
          clock: serviceClockOf(result.scannedAt, receivedAt),
          at: receivedAt,
        });
        setReference('');
      })
      .catch(() => undefined);
  };

  const scanError = scanCommand.error;
  const passMessage = scanError ? passErrorMessage(scanError) : null;
  const arrivalsToday = occupancy.data?.arrivals.people;

  return (
    <section aria-labelledby="arrival-title" className="ops-screen arrival">
      <PageHeader
        eyebrow={`Operate · Front desk${
          arrivalsToday !== undefined ? ` · ${arrivalsToday} arrived today` : ''
        }`}
        title="Arrival scanner"
        titleId="arrival-title"
        actions={<OfflineQueueChip />}
      />
      <AreaTabs label="Arrival and attendance screens" tabs={ARRIVAL_TABS} />
      <OfflineQueueStatus />
      {!facility.facilityId ? (
        facility.loading ? (
          <LoadingFacilities />
        ) : (
          <ChooseFacility purpose="scan passes and record arrivals" />
        )
      ) : (
        <div className="split arrival-split">
          <div className="split-main">
            <GlassCard tone="night" className="scanner" aria-labelledby="scan-title">
              <div className="scanner-head">
                <h3 id="scan-title">Scan a pass</h3>
                <span className={online ? 'live-chip' : 'scanner-offline'}>
                  {online ? <span className="live-dot" aria-hidden="true" /> : null}
                  {online ? 'Reader ready' : 'Offline'}
                </span>
              </div>
              <div className="scanner-frame" data-online={online} aria-hidden="true">
                <span className="scanner-box">
                  <Icon name="qr_code_scanner" size={44} />
                  <span className="scanner-line" />
                </span>
                <span className="scanner-hint">
                  {online
                    ? 'Scan the facility pass with the reader or the camera, or type its reference below'
                    : 'Scanning needs a connection'}
                </span>
              </div>
              <CameraScanner
                disabled={!online || scanCommand.isProcessing}
                onDetected={(value) => {
                  if (scanCommand.error) scanCommand.reset();
                  setReference(value);
                  openSelection(value);
                }}
              />
              <form
                className="ops-form scanner-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  openSelection();
                }}
              >
                <TextField
                  label="Pass reference"
                  value={reference}
                  onChange={(value) => {
                    setReference(value);
                    if (scanCommand.error) scanCommand.reset();
                  }}
                  hint="Scan with a connected reader or type the reference. Nothing is recorded until you choose who is arriving."
                  error={passMessage ?? undefined}
                  disabled={!online}
                />
                <div className="ops-actions">
                  <Button
                    type="submit"
                    busy={scanCommand.isProcessing}
                    disabled={!online || reference.trim().length === 0}
                  >
                    Open selection
                  </Button>
                </div>
              </form>
              {!online ? (
                <p className="caption">
                  Scanning needs a connection. A pass scanned before the connection was lost stays
                  open below; arrivals for it are queued on this device.
                </p>
              ) : null}
              {scanError && !passMessage ? (
                <div className="scanner-error">
                  <CommandError
                    error={scanError}
                    onRetry={() => openSelection()}
                    subject="This pass"
                  />
                </div>
              ) : null}
              {scanError && passMessage ? <ErrorReference error={scanError} /> : null}
            </GlassCard>
            {scan ? (
              <ArrivalSelection
                key={scan.result.pass.id + scan.result.scannedAt}
                scan={scan.result}
                snapshot={scan.snapshot}
                clock={scan.clock}
                receivedAt={scan.at}
                facilityId={facility.facilityId}
                timezone={facility.timezone}
                onDone={() => setScan(null)}
              />
            ) : null}
            <PersonLookupArrival
              facilityId={facility.facilityId}
              timezone={facility.timezone}
              window={facility.window}
            />
          </div>
          <aside className="split-side" aria-label="At the facility now">
            {occupancy.data ? (
              <section className="card arrival-occupancy" aria-labelledby="occupancy-title">
                <h3 id="occupancy-title">Today at the desk</h3>
                <ul className="ops-tally" aria-hidden="true">
                  <li data-tone="success">
                    <span className="ops-tally-value">{occupancy.data.arrivals.people}</span>
                    <span className="ops-tally-label">Arrivals</span>
                  </li>
                  <li>
                    <span className="ops-tally-value">{occupancy.data.departures.people}</span>
                    <span className="ops-tally-label">Departures</span>
                  </li>
                  <li>
                    <span className="ops-tally-value">{occupancy.data.recordedOnSite}</span>
                    <span className="ops-tally-label">Recorded on site</span>
                  </li>
                </ul>
                <p className="caption" data-testid="occupancy">
                  Arrivals recorded today: {occupancy.data.arrivals.people}; departures:{' '}
                  {occupancy.data.departures.people}; recorded on site:{' '}
                  {occupancy.data.recordedOnSite}.{' '}
                  {occupancy.data.occupancy.status === 'verified'
                    ? `Verified occupancy: ${occupancy.data.occupancy.verifiedOccupancy ?? 0}.`
                    : 'Not verified occupancy.'}{' '}
                  {occupancy.data.occupancy.statement}
                </p>
              </section>
            ) : null}
            <SessionsNow
              facilityId={facility.facilityId}
              timezone={facility.timezone}
              window={facility.window}
            />
          </aside>
        </div>
      )}
    </section>
  );
}

interface SelectionProps {
  scan: PassScan;
  snapshot: RosterSnapshot;
  /** The service's clock as seen at the scan: queued arrivals are dated on it. */
  clock: ServiceClock;
  /** When this device received the scan, by its own clock (the roster's age). */
  receivedAt: Date;
  facilityId: string;
  timezone: string | null;
  onDone: () => void;
}

const checkinKey = (personId: string, activity: ScanActivity) =>
  `checkin|${personId}|${activity.activity.id}`;

function ArrivalSelection({
  scan,
  snapshot,
  clock,
  receivedAt,
  facilityId,
  timezone,
  onDone,
}: SelectionProps) {
  const { online, services } = useApp();
  const queue = useOfflineQueue();
  const now = useNow();
  const pickup = useSupervisedPickup();
  const [arriving, setArriving] = useState<Record<string, boolean>>({});
  const [categories, setCategories] = useState<Record<string, Category | ''>>({});
  const [checkins, setCheckins] = useState<Record<string, boolean>>({});
  const [missing, setMissing] = useState<string[]>([]);
  const [queued, setQueued] = useState<number | null>(null);
  const commands = useKeyedCommands({ invalidate: [['api', '/facilities/{id}/occupancy']] });
  const [visitIds, setVisitIds] = useState<Record<string, string>>({});

  const maxAge = services.config.offlineRosterMaxAgeMs ?? null;
  // Measured on the device clock it was received by (the snapshot time is the service's).
  const rosterAgeMs = now.getTime() - receivedAt.getTime();
  const rosterTooOld = maxAge !== null && rosterAgeMs > maxAge;

  const categoryOf = (person: ScanPerson): Category | '' =>
    categories[person.personId] ?? (person.activities.length > 0 ? 'participant' : '');

  // Already recorded in this selection: never sent again (a retry resends only what is missing).
  const selectedArrivals = scan.people.filter(
    (p) => arriving[p.personId] && !p.onSite && visitIds[p.personId] === undefined,
  );
  const selectedCheckins = scan.people.flatMap((p) =>
    p.activities
      .filter(
        (a) =>
          checkins[checkinKey(p.personId, a)] &&
          !a.checkin &&
          commands.outcome(checkinKey(p.personId, a)).status !== 'success',
      )
      .map((a) => ({ person: p, activity: a })),
  );
  const nothingSelected = selectedArrivals.length === 0 && selectedCheckins.length === 0;

  const submit = async () => {
    const unset = selectedArrivals.filter((p) => categoryOf(p) === '').map((p) => p.personId);
    setMissing(unset);
    if (unset.length > 0) return;

    if (!online) {
      if (rosterTooOld) return;
      queue.enqueue(
        selectedArrivals.map((p) => ({
          item: {
            kind: 'arrival' as const,
            clientObservationId: queue.newObservationId(),
            observedAt: clock.at(services.now()),
            personId: p.personId,
            visitorCategory: categoryOf(p) as Category,
          },
          facilityId,
          snapshot,
          context: 'Facility arrival',
        })),
      );
      setQueued(selectedArrivals.length);
      setArriving({});
      return;
    }

    let visits: Record<string, string> = { ...visitIds };
    if (selectedArrivals.length > 0) {
      const recorded = (await commands.run('visits', 'post', '/visits', {
        body: {
          facilityId,
          passId: scan.pass.id,
          arrivals: selectedArrivals.map((p) => ({
            personId: p.personId,
            visitorCategory: categoryOf(p) as Category,
          })),
        },
      })) as RecordedVisits | undefined;
      if (!recorded) return;
      for (const v of recorded.visits) if (v.personId) visits[v.personId] = v.id;
      visits = { ...visits };
      setVisitIds(visits);
      // Recorded people are no longer "arriving": their row shows Arrived from now on (SPK-ENTRY-001).
      setArriving((prev) => {
        const next = { ...prev };
        for (const v of recorded.visits) if (v.personId) delete next[v.personId];
        return next;
      });
    }
    for (const { person, activity } of selectedCheckins) {
      const ref = activityFromDetail(activity.activity);
      if (!ref) continue;
      const visitId = visits[person.personId] ?? person.visitId ?? undefined;
      await commands.run(checkinKey(person.personId, activity), 'post', '/session-checkins', {
        body: { personId: person.personId, activity: ref, ...(visitId ? { visitId } : {}) },
      });
    }
  };

  const visitsOutcome = commands.outcome('visits');

  return (
    <section className="card card-flush selection" aria-labelledby="selection-title">
      <div className="selection-band">
        <Icon name="qr_code" size={22} />
        <span className="selection-band-text">
          <span className="selection-band-title">Pass scanned · nothing recorded yet</span>
          <LastUpdated at={receivedAt} now={now} prefix="Scanned" />
        </span>
      </div>
      <div className="selection-body">
        <h3 id="selection-title">Who is arriving?</h3>
        <p>
          Tick only the people arriving now and the sessions they attend. Nobody is marked present
          by the scan.
        </p>
        {!online ? (
          <StateView
            variant="offline-stale"
            offline
            updatedAt={receivedAt}
            now={now}
            unavailableActions={[
              'session check-in',
              'payments',
              'capacity',
              'guardian changes',
              'roster transfers',
              ...(pickup ? ['pickup checks'] : []),
            ]}
          />
        ) : null}
        {!online && rosterTooOld ? (
          <StateView
            variant="unavailable"
            title="Roster too old to queue against"
            description="This scan is older than the configured maximum roster age. Reconnect and scan the pass again."
          />
        ) : null}
        {!online && maxAge === null ? (
          <StateView
            variant="pending-decision"
            subject="A maximum roster age for offline queuing"
            decisions={['DEC-033']}
            owner="Operations"
          />
        ) : null}
        {scan.people.length === 0 ? (
          <StateView
            variant="empty"
            title="Nobody to select"
            description="This pass resolves to nobody with an active record at this facility today."
          />
        ) : (
          <ul className="ops-cards" aria-label="People on this pass">
            {scan.people.map((person) => (
              <PersonSelection
                key={person.personId}
                person={person}
                timezone={timezone}
                online={online}
                arriving={!!arriving[person.personId]}
                onArriving={(value) =>
                  setArriving((prev) => ({ ...prev, [person.personId]: value }))
                }
                category={categoryOf(person)}
                onCategory={(value) =>
                  setCategories((prev) => ({ ...prev, [person.personId]: value as Category | '' }))
                }
                categoryMissing={missing.includes(person.personId)}
                checkinSelected={(a) => !!checkins[checkinKey(person.personId, a)]}
                onCheckin={(a, value) =>
                  setCheckins((prev) => ({ ...prev, [checkinKey(person.personId, a)]: value }))
                }
                commands={commands}
                arrivalRecorded={visitIds[person.personId] !== undefined}
              />
            ))}
          </ul>
        )}
        {visitsOutcome.status === 'error' && visitsOutcome.error ? (
          <CommandError error={visitsOutcome.error} onRetry={() => void submit()} />
        ) : null}
        {queued !== null ? (
          <CommandSuccess
            tone="warning"
            label={`${queued} arrival${queued === 1 ? '' : 's'} queued on this device: not yet recorded`}
          >
            <span className="caption">They synchronise once when the connection returns.</span>
          </CommandSuccess>
        ) : null}
      </div>
      <div className="ops-actions selection-actions">
        <Button
          onClick={() => void submit()}
          busy={commands.anyPending}
          disabled={nothingSelected || (!online && (rosterTooOld || selectedArrivals.length === 0))}
        >
          {online ? 'Record selected' : 'Queue selected arrivals'}
        </Button>
        <Button variant="secondary" onClick={onDone}>
          Scan next
        </Button>
      </div>
    </section>
  );
}

function PersonSelection({
  person,
  timezone,
  online,
  arriving,
  onArriving,
  category,
  onCategory,
  categoryMissing,
  checkinSelected,
  onCheckin,
  commands,
  arrivalRecorded,
}: {
  person: ScanPerson;
  timezone: string | null;
  online: boolean;
  arriving: boolean;
  onArriving: (value: boolean) => void;
  category: Category | '';
  onCategory: (value: string) => void;
  categoryMissing: boolean;
  checkinSelected: (a: ScanActivity) => boolean;
  onCheckin: (a: ScanActivity, value: boolean) => void;
  commands: ReturnType<typeof useKeyedCommands>;
  arrivalRecorded: boolean;
}) {
  const name = `${person.givenName} ${person.familyName}`.trim();
  const onSite = person.onSite || arrivalRecorded;
  return (
    <li aria-label={name} className="arrival-person" data-on-site={onSite}>
      <div className="arrival-person-head">
        <span className="ops-avatar" aria-hidden="true">
          {initialsOf(name)}
        </span>
        <span className="arrival-person-text">
          <span className="arrival-person-name">{name}</span>
          <span className="caption">
            {person.kind === 'child' ? 'Child' : 'Adult'} · {RELATION_LABEL[person.relation]}
          </span>
        </span>
      </div>
      <CareNotesFlag notes={person.careNotes} name={name} />
      {onSite ? (
        <StatusBadge tone="success" label="Arrived" />
      ) : (
        <>
          <CheckboxField
            label={`Record arrival at the facility for ${name}`}
            checked={arriving}
            onChange={onArriving}
          />
          {arriving ? (
            <SelectField
              label={`Visitor category for ${name}`}
              value={category}
              onChange={onCategory}
              options={CATEGORY_OPTIONS}
              placeholder="Choose a category"
              hint="Which categories this facility uses is pending."
              error={categoryMissing ? 'Choose a visitor category.' : undefined}
            />
          ) : null}
        </>
      )}
      {person.activities.length === 0 ? (
        <p className="caption">No session today for {name}.</p>
      ) : (
        <ul className="ops-history" aria-label={`Sessions today for ${name}`}>
          {person.activities.map((activity) => (
            <ActivityCheckin
              key={activity.activity.id}
              person={person}
              name={name}
              activity={activity}
              timezone={timezone}
              online={online}
              selected={checkinSelected(activity)}
              onSelected={(value) => onCheckin(activity, value)}
              commands={commands}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function ActivityCheckin({
  person,
  name,
  activity,
  timezone,
  online,
  selected,
  onSelected,
  commands,
}: {
  person: ScanPerson;
  name: string;
  activity: ScanActivity;
  timezone: string | null;
  online: boolean;
  selected: boolean;
  onSelected: (value: boolean) => void;
  commands: ReturnType<typeof useKeyedCommands>;
}) {
  const key = checkinKey(person.personId, activity);
  const outcome = commands.outcome(key);
  const recheckKey = `recheck|${key}`;
  const recheck = commands.outcome(recheckKey);
  const fromCommand = (recheck.data ?? outcome.data) as SessionCheckin | undefined;
  const when = formatRange(activity.scheduledStart, activity.scheduledEnd, timezone);
  const ref = activityFromDetail(activity.activity);
  const attendanceLink = ref ? `/arrival/attendance${activitySearch(ref)}` : null;

  if (activity.checkin && !fromCommand && activity.checkin.status === 'held') {
    // SPK-ENTRY-004: a check-in already held when the pass is scanned is read with its issues and
    // revision, so it is actionable ("Check again") like a fresh one.
    return (
      <HeldCheckin
        checkinId={activity.checkin.id}
        title={activity.title}
        person={{ givenName: person.givenName, name }}
        when={when}
        timezone={timezone}
        commands={commands}
        recheckKey={recheckKey}
      />
    );
  }
  if (activity.checkin && !fromCommand) {
    const badge = CHECKIN_STATUS[activity.checkin.status];
    return (
      <li>
        <StatusBadge
          tone={badge.tone}
          label={
            activity.checkin.status === 'admitted'
              ? `Checked in to ${activity.title}`
              : `${badge.label}: ${activity.title}`
          }
        />{' '}
        <span className="caption">{when}</span>
      </li>
    );
  }
  if (fromCommand) {
    return (
      <li>
        <CheckinOutcome
          checkin={fromCommand}
          title={activity.title}
          person={{ givenName: person.givenName, name }}
          timezone={timezone}
          busy={recheck.status === 'pending'}
          onRecheck={() =>
            void commands.run(recheckKey, 'post', '/session-checkins/{id}/recheck', {
              path: { id: fromCommand.id },
              body: { expectedRevision: fromCommand.revision },
            })
          }
        />
        {recheck.status === 'error' && recheck.error ? (
          <CommandError error={recheck.error} subject="This check-in" />
        ) : null}
      </li>
    );
  }
  return (
    <li>
      <CheckboxField
        label={`Check ${name} in to ${activity.title}`}
        hint={`${when} · ${humanize(activity.basis.kind)} ${humanize(activity.basis.status).toLowerCase()}${online ? '' : ' · Check-in needs a connection'}`}
        checked={selected}
        disabled={!online}
        onChange={onSelected}
      />
      {attendanceLink ? (
        <Link to={attendanceLink} className="caption">
          Session attendance for {activity.title}
        </Link>
      ) : null}
      {outcome.status === 'error' && outcome.error ? (
        <CommandError error={outcome.error} subject="This check-in" />
      ) : null}
    </li>
  );
}

function HeldCheckin({
  checkinId,
  title,
  person,
  when,
  timezone,
  commands,
  recheckKey,
}: {
  checkinId: string;
  title: string;
  person: { givenName: string; name: string };
  when: string;
  timezone: string | null;
  commands: ReturnType<typeof useKeyedCommands>;
  recheckKey: string;
}) {
  const held = useApiQuery({
    path: '/session-checkins/{id}',
    request: { path: { id: checkinId } },
  });
  const recheck = commands.outcome(recheckKey);
  const current = (recheck.data as SessionCheckin | undefined) ?? held.data;
  if (!current) {
    return (
      <li>
        <StatusBadge tone="warning" label={`Check-in held: ${title}`} />{' '}
        <span className="caption">{when}</span>
        {held.error ? (
          <CommandError
            error={held.error}
            onRetry={() => void held.refetch()}
            subject="This check-in"
          />
        ) : (
          <span className="caption"> Reading the check-in…</span>
        )}
      </li>
    );
  }
  return (
    <li>
      <CheckinOutcome
        checkin={current}
        title={title}
        person={person}
        timezone={timezone}
        busy={recheck.status === 'pending'}
        onRecheck={() =>
          void commands.run(recheckKey, 'post', '/session-checkins/{id}/recheck', {
            path: { id: current.id },
            body: { expectedRevision: current.revision },
          })
        }
      />
      {recheck.status === 'error' && recheck.error ? (
        <CommandError error={recheck.error} subject="This check-in" />
      ) : null}
    </li>
  );
}
