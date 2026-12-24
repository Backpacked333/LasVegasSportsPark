/**
 * SCR-S-32 Availability and qualifications (SPK-STAFF-001, DEC-011, POL-033).
 *
 * - Qualification evidence (`GET /v1/qualifications`): verify, reject (reason) or revoke (reason),
 *   offered where the workforce Qualification machine has the transition; each sends the expected
 *   revision. Evidence is a reference (a certificate number or document location), not a file.
 *   Which qualifications a role requires is DEC-011 (pending): the screen records and verifies
 *   evidence and does not invent requirements.
 * - Availability windows per person (`GET /v1/availability` needs a person): add an available or
 *   unavailable window, withdraw one with a reason (kept for history).
 * - Officials and coaches come from the staff directory (`GET /v1/staff-directory`, ID-05: names,
 *   roles and facility scopes in effect, never contacts; coaches and officials only for viewers
 *   with the workforce directory permission), filtered by role and the selected facility, searched
 *   by name and paged. People are chosen from it, never typed as record ids.
 */
import type { Schema } from '@sportspark/api-client';
import { actorPhrase } from '../../ui/codes';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { AreaTabs, STAFF_TABS } from '../../features/operations/AreaTabs';
import { CompeteHeader } from '../../features/competition/page';
import './staff.css';
import { useKeyedCommands } from '../../features/operations/commands';
import { nameOf, useOperatingFacility, usePersonNames } from '../../features/operations/context';
import { CommandError, CommandSuccess } from '../../features/operations/feedback';
import {
  CheckboxField,
  SelectField,
  TextAreaField,
  TextField,
  fieldErrorsOf,
} from '../../features/operations/fields';
import {
  formatInstant,
  formatRange,
  humanize,
  inputZoneHint,
  readZonedInput,
} from '../../features/operations/format';
import { AVAILABILITY_KIND, QUALIFICATION_STATUS } from '../../features/operations/labels';
import { useNow } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandButton } from '../../ui/CommandButton';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import { LoadMore } from '../../ui/LoadMore';
import {
  StaffPicker,
  roleWords,
  useStaffDirectory,
  type StaffRole,
} from '../../features/operations/StaffPicker';

type Qualification = Schema<'Qualification'>;
type QualificationStatus = Schema<'QualificationStatus'>;
type Availability = Schema<'StaffAvailability'>;

/** Workforce QualificationMachine transitions. */
const QUALIFICATION_ACTIONS: Record<
  QualificationStatus,
  readonly ('verify' | 'reject' | 'revoke')[]
> = {
  pending_verification: ['verify', 'reject'],
  verified: ['revoke'],
  rejected: [],
  revoked: [],
};
const QUALIFICATIONS_KEY = ['api', '/qualifications'] as const;
const AVAILABILITY_KEY = ['api', '/availability'] as const;

export function AvailabilityQualificationsScreen() {
  const facility = useOperatingFacility();
  const [status, setStatus] = useState<QualificationStatus | ''>('pending_verification');
  const qualifications = useApiQuery({
    path: '/qualifications',
    request: { query: { status: status || undefined } },
  });
  const people = useMemo(
    () => [...new Set((qualifications.data ?? []).map((q) => q.personId))],
    [qualifications.data],
  );
  const names = usePersonNames(people);
  const [availabilityFor, setAvailabilityFor] = useState<{ id: string; name: string } | null>(null);
  return (
    <section aria-labelledby="availability-title" className="compete staff-area">
      <CompeteHeader
        eyebrow="Compete · Staff and officials"
        title="Availability and qualifications"
        titleId="availability-title"
        intro="Who is free and qualified to officiate or coach: qualification evidence with its expiry, and each person’s availability windows."
        actions={<AreaTabs label="Staff and officials screens" tabs={STAFF_TABS} />}
      />
      <section className="ops-section" aria-labelledby="qualifications-title">
        <h3 id="qualifications-title">Qualification evidence</h3>
        <SelectField
          label="Show"
          value={status}
          onChange={(v) => setStatus(v as QualificationStatus | '')}
          placeholder="Every state"
          options={(Object.keys(QUALIFICATION_STATUS) as QualificationStatus[]).map((s) => ({
            value: s,
            label: QUALIFICATION_STATUS[s].label,
          }))}
        />
        <QueryBoundary
          query={qualifications}
          label="qualification evidence"
          isEmpty={(data) => data.length === 0}
          empty={{
            title: 'No qualification evidence',
            description: 'Evidence recorded for officials and coaches appears here.',
          }}
          unavailableOffline={['verifying, rejecting and revoking evidence']}
        >
          {(data) => (
            <ul className="list" aria-label="Qualification evidence">
              {data.map((q) => (
                <QualificationRow
                  key={q.id}
                  qualification={q}
                  name={nameOf(names, q.personId)}
                  timezone={facility.timezone}
                />
              ))}
            </ul>
          )}
        </QueryBoundary>
        <RecordQualification />
      </section>
      <OfficialsAndCoaches
        facilityId={facility.facilityId}
        ready={!facility.loading}
        onChoose={(person) => setAvailabilityFor(person)}
      />
      <AvailabilitySection
        key={availabilityFor?.id ?? 'me'}
        myPersonId={facility.personId}
        initial={availabilityFor}
        people={people.map((id) => ({ id, name: nameOf(names, id) }))}
      />
    </section>
  );
}

const STAFFING_ROLES: readonly { value: StaffRole | ''; label: string }[] = [
  { value: '', label: 'Officials and coaches' },
  { value: 'official', label: 'Officials' },
  { value: 'coach', label: 'Coaches' },
];

/**
 * SCR-S-32 "Assignment scope per official and coach" from the staff directory (ID-05). The API
 * filters by one role, so "Officials and coaches" is two reads (role=official and role=coach),
 * each paged by its own cursor: nothing is filtered on the client, and "nobody" is said only when
 * the API answered an empty list with no further page.
 */
function OfficialsAndCoaches({
  facilityId,
  ready,
  onChoose,
}: {
  facilityId: string | null;
  /** The viewer's facility scope is known (`GET /me` answered). */
  ready: boolean;
  onChoose: (person: { id: string; name: string }) => void;
}) {
  const [role, setRole] = useState<StaffRole | ''>('');
  const [search, setSearch] = useState('');
  const roles: readonly StaffingRole[] = role ? [role as StaffingRole] : ['official', 'coach'];
  return (
    <section className="ops-section" aria-labelledby="officials-title">
      <h3 id="officials-title">Officials and coaches</h3>
      <div className="ops-form">
        <SelectField
          label="Role"
          value={role}
          onChange={(v) => setRole(v as StaffRole | '')}
          options={STAFFING_ROLES.map((r) => ({ value: r.value, label: r.label }))}
        />
        <TextField
          label="Find by name"
          value={search}
          onChange={setSearch}
          type="search"
          hint="The first letters of the given or family name."
          onEnter={() => undefined}
        />
      </div>
      {roles.map((r) => (
        <DirectoryByRole
          key={r}
          role={r}
          facilityId={facilityId}
          search={search}
          ready={ready}
          titled={roles.length > 1}
          onChoose={onChoose}
        />
      ))}
    </section>
  );
}

type StaffingRole = 'official' | 'coach';

const STAFFING_WORDS: Record<StaffingRole, { plural: string; one: string }> = {
  official: { plural: 'Officials', one: 'an official' },
  coach: { plural: 'Coaches', one: 'a coach' },
};

function DirectoryByRole({
  role,
  facilityId,
  search,
  ready,
  titled,
  onChoose,
}: {
  role: StaffingRole;
  facilityId: string | null;
  search: string;
  ready: boolean;
  /** Both roles are shown: each list has its own heading. */
  titled: boolean;
  onChoose: (person: { id: string; name: string }) => void;
}) {
  const directory = useStaffDirectory({ facilityId, role, query: search, enabled: ready });
  const words = STAFFING_WORDS[role];
  const headingId = `officials-${role}-title`;
  return (
    <div
      className="ops-section"
      role="group"
      aria-labelledby={titled ? headingId : undefined}
      aria-label={titled ? undefined : words.plural}
    >
      {titled ? <h4 id={headingId}>{words.plural}</h4> : null}
      <QueryBoundary
        query={directory}
        label={words.plural.toLowerCase()}
        isEmpty={(items) => items.length === 0 && !directory.hasNextPage}
        empty={{
          title: `No ${words.plural.toLowerCase()}`,
          description: facilityId
            ? `Nobody holds ${words.one} role at this facility now (or the directory leaves them out for your role).`
            : `Nobody holds ${words.one} role now (or the directory leaves them out for your role).`,
        }}
      >
        {(items) =>
          items.length === 0 ? (
            <p className="caption">
              None on the pages loaded so far; load more to see the rest of the directory.
            </p>
          ) : (
            <ul className="list" aria-label={words.plural}>
              {items.map((s) => (
                <li key={s.personId} aria-label={s.displayName}>
                  <div className="row-text">
                    <span className="row-title">{s.displayName}</span>
                    <span className="caption">
                      {s.scopes
                        .map(
                          (scope) =>
                            `${roleWords([scope.role])}: ${
                              scope.facilityIds.length === 0
                                ? 'every facility'
                                : `${scope.facilityIds.length} ${scope.facilityIds.length === 1 ? 'facility' : 'facilities'}`
                            }`,
                        )
                        .join(' · ')}
                    </span>
                  </div>
                  <Button
                    variant="secondary"
                    aria-label={`Availability of ${s.displayName}`}
                    onClick={() => onChoose({ id: s.personId, name: s.displayName })}
                  >
                    Availability
                  </Button>
                </li>
              ))}
            </ul>
          )
        }
      </QueryBoundary>
      <LoadMore pages={directory} label={words.plural.toLowerCase()} />
    </div>
  );
}

function QualificationRow({
  qualification: q,
  name,
  timezone,
}: {
  qualification: Qualification;
  name: string;
  /** The zone the validity was entered in (the operating facility's, SPK-SCHED-008). */
  timezone: string | null;
}) {
  const commands = useKeyedCommands({ invalidate: [QUALIFICATIONS_KEY] });
  const [reasonFor, setReasonFor] = useState<'reject' | 'revoke' | null>(null);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const badge = QUALIFICATION_STATUS[q.status];
  const actions = QUALIFICATION_ACTIONS[q.status];
  const label = `${humanize(q.kind)}${q.level ? ` (${q.level})` : ''}`;
  const outcomeOf = (k: string) => commands.outcome(`${k}|${q.id}`);
  const failedKind = (['verify', 'reject', 'revoke'] as const).find((k) => outcomeOf(k).error);
  const error = failedKind ? outcomeOf(failedKind).error : undefined;
  const queryClient = useQueryClient();
  const reload = () => {
    if (failedKind) commands.reset(`${failedKind}|${q.id}`);
    void queryClient.invalidateQueries({ queryKey: QUALIFICATIONS_KEY });
  };
  const run = (k: 'verify' | 'reject' | 'revoke') => {
    if (k !== 'verify' && !reason.trim()) {
      setMissing(true);
      return;
    }
    setMissing(false);
    const body =
      k === 'verify'
        ? { expectedRevision: q.revision }
        : { expectedRevision: q.revision, reason: reason.trim() };
    const path = `/qualifications/{id}/${k}` as const;
    void commands.run(`${k}|${q.id}`, 'post', path, {
      path: { id: q.id },
      body: body as { expectedRevision: number; reason: string },
    });
  };
  return (
    <li aria-label={`${name}: ${label}`}>
      <div className="row-text">
        <span className="row-title">
          {name}: {label}
        </span>
        <StatusBadge tone={badge.tone} label={badge.label} />
        <span className="caption">
          Valid from {formatInstant(q.validFrom, timezone)}
          {q.validTo ? ` to ${formatInstant(q.validTo, timezone)}` : ''}
          {q.evidenceReference ? ` · Evidence: ${q.evidenceReference}` : ' · No evidence reference'}
          {q.verifiedBy ? ` · Verified by ${actorPhrase(q.verifiedBy.actorLabel)}` : ''}
          {q.statusReason ? ` · ${q.statusReason}` : ''}
        </span>
      </div>
      {actions.length > 0 ? (
        <div className="ops-actions">
          {actions.includes('verify') ? (
            <CommandButton
              busy={outcomeOf('verify').status === 'pending'}
              aria-label={`Verify ${label} for ${name}`}
              onClick={() => run('verify')}
            >
              Verify
            </CommandButton>
          ) : null}
          {actions.includes('reject') ? (
            <Button
              variant="secondary"
              aria-label={`Reject ${label} for ${name}`}
              onClick={() => setReasonFor('reject')}
            >
              Reject
            </Button>
          ) : null}
          {actions.includes('revoke') ? (
            <Button
              variant="secondary"
              aria-label={`Revoke ${label} for ${name}`}
              onClick={() => setReasonFor('revoke')}
            >
              Revoke
            </Button>
          ) : null}
        </div>
      ) : null}
      {reasonFor ? (
        <form
          className="ops-form"
          aria-label={`${humanize(reasonFor)} ${label} for ${name}`}
          onSubmit={(event) => {
            event.preventDefault();
            run(reasonFor);
          }}
        >
          <TextAreaField
            label={`Reason to ${reasonFor}`}
            value={reason}
            onChange={setReason}
            required
            error={missing ? 'A reason is required.' : undefined}
          />
          <CommandButton type="submit" busy={outcomeOf(reasonFor).status === 'pending'}>
            Confirm {reasonFor}
          </CommandButton>
        </form>
      ) : null}
      {error ? (
        <CommandError
          error={error}
          onRetry={failedKind ? () => run(failedKind) : undefined}
          onReload={reload}
          subject="This evidence"
        />
      ) : null}
    </li>
  );
}

/** What staff type ("Background check") as the name it is stored and checked under. */
function qualificationName(typed: string): string {
  return typed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function RecordQualification() {
  const { timezone, facilityId } = useOperatingFacility();
  const [open, setOpen] = useState(false);
  const [personId, setPersonId] = useState('');
  const [kind, setKind] = useState('');
  const [level, setLevel] = useState('');
  const [evidence, setEvidence] = useState('');
  const [validFrom, setValidFrom] = useState('');
  const [validTo, setValidTo] = useState('');
  const [verify, setVerify] = useState(false);
  const [missing, setMissing] = useState<Record<string, string>>({});
  const command = useApiCommand('post', '/qualifications', { invalidate: [QUALIFICATIONS_KEY] });
  const apiErrors = fieldErrorsOf(command.error);
  if (!open) {
    return (
      <div className="ops-actions">
        <Button variant="secondary" onClick={() => setOpen(true)}>
          Record qualification evidence
        </Button>
      </div>
    );
  }
  const submit = () => {
    // SPK-SCHED-008: a time that happens twice or never on a daylight-saving change is refused.
    const fromInput = readZonedInput(validFrom, timezone);
    const toInput = readZonedInput(validTo, timezone);
    const from = fromInput.iso;
    const to = toInput.iso;
    const next: Record<string, string> = {};
    const kindName = qualificationName(kind);
    if (!kindName) next.kind = 'Name the qualification.';
    if (fromInput.error) next.validFrom = fromInput.error;
    else if (!from) next.validFrom = 'Give the date it is valid from.';
    if (toInput.error) next.validTo = toInput.error;
    setMissing(next);
    if (Object.keys(next).length > 0 || !from) return;
    void command
      .submit({
        body: {
          ...(personId ? { personId } : {}),
          kind: kindName,
          ...(level.trim() ? { level: level.trim() } : {}),
          ...(evidence.trim() ? { evidenceReference: evidence.trim() } : {}),
          validFrom: from,
          ...(to ? { validTo: to } : {}),
          verify,
        },
      })
      .catch(() => undefined);
  };
  return (
    <form
      className="ops-form ops-section"
      aria-label="Record qualification evidence"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <StaffPicker
        label="Official or coach"
        value={personId}
        onChange={(id) => setPersonId(id)}
        facilityId={facilityId}
        hint="Leave unchosen to record your own evidence."
        error={apiErrors.personId}
      />
      <TextField
        label="Qualification"
        value={kind}
        onChange={setKind}
        required
        hint="For example background check, or referee grade 8. A children's session asks its coaches for a background check."
        error={missing.kind ?? apiErrors.kind}
      />
      <TextField
        label="Level (optional)"
        value={level}
        onChange={setLevel}
        error={apiErrors.level}
      />
      <TextField
        label="Evidence reference (optional)"
        value={evidence}
        onChange={setEvidence}
        hint="A certificate number or where the document is kept."
        error={apiErrors.evidenceReference}
      />
      <TextField
        label="Valid from"
        type="datetime-local"
        value={validFrom}
        onChange={setValidFrom}
        hint={inputZoneHint(timezone)}
        required
        error={missing.validFrom ?? apiErrors.validFrom}
      />
      <TextField
        label="Valid to (optional)"
        type="datetime-local"
        value={validTo}
        onChange={setValidTo}
        hint={inputZoneHint(timezone)}
        error={missing.validTo ?? apiErrors.validTo}
      />
      <CheckboxField
        label="Record as verified"
        checked={verify}
        onChange={setVerify}
        hint="Only staff who manage qualifications may record verified evidence; others' evidence awaits verification."
      />
      <div className="ops-actions">
        <CommandButton type="submit" busy={command.isProcessing}>
          Record evidence
        </CommandButton>
        <Button variant="secondary" onClick={() => setOpen(false)}>
          Close
        </Button>
      </div>
      {command.error && Object.keys(apiErrors).length === 0 ? (
        <CommandError error={command.error} onRetry={submit} />
      ) : null}
      {command.data ? (
        <CommandSuccess label={QUALIFICATION_STATUS[command.data.status].label} />
      ) : null}
    </form>
  );
}

function AvailabilitySection({
  myPersonId,
  people,
  initial,
}: {
  myPersonId: string | null;
  people: { id: string; name: string }[];
  /** A person chosen from the officials and coaches list. */
  initial: { id: string; name: string } | null;
}) {
  const now = useNow(60_000);
  const { facilityId, timezone } = useOperatingFacility();
  const [choice, setChoice] = useState<string>(initial?.id ?? 'me');
  const [picked, setPicked] = useState('');
  const known = [
    ...(initial && !people.some((p) => p.id === initial.id) ? [initial] : []),
    ...people,
  ];
  const personId = choice === 'me' ? myPersonId : choice === 'other' ? picked || null : choice;
  // The window moves by the hour: `now` is a new instant on every render, and a read keyed on it
  // started again each time the screen re-rendered (choosing another person re-renders while their
  // names load), so "Loading availability…" never finished (walkthrough issue 15).
  const hour = Math.floor(now.getTime() / 3_600_000) * 3_600_000;
  const from = useMemo(() => new Date(hour - 86_400_000).toISOString(), [hour]);
  const to = useMemo(() => new Date(hour + 30 * 86_400_000).toISOString(), [hour]);
  const windows = useApiQuery({
    path: '/availability',
    request: { query: { personId: personId ?? undefined, from, to, includeWithdrawn: 'true' } },
    enabled: personId !== null,
  });
  return (
    <section className="ops-section" aria-labelledby="windows-title">
      <h3 id="windows-title">Availability (next 30 days)</h3>
      <SelectField
        label="Whose availability"
        value={choice}
        onChange={setChoice}
        options={[
          { value: 'me', label: 'Mine' },
          ...known.map((p) => ({ value: p.id, label: p.name })),
          { value: 'other', label: 'Someone from the staff directory' },
        ]}
      />
      {choice === 'other' ? (
        <StaffPicker
          label="Official or coach"
          value={picked}
          onChange={(id) => setPicked(id)}
          facilityId={facilityId}
        />
      ) : null}
      {personId ? (
        <>
          <QueryBoundary
            query={windows}
            label="availability"
            isEmpty={(data) => data.length === 0}
            empty={{
              title: 'No windows',
              description: 'No availability or unavailability is recorded for the next 30 days.',
            }}
            unavailableOffline={['adding and withdrawing windows']}
          >
            {(data) => (
              <ul className="list" aria-label="Availability windows">
                {data.map((w) => (
                  <WindowRow key={w.id} window={w} timezone={timezone} />
                ))}
              </ul>
            )}
          </QueryBoundary>
          <AddWindow personId={choice === 'me' ? null : personId} />
        </>
      ) : (
        <p className="caption">Choose a person.</p>
      )}
    </section>
  );
}

/** Shown in the zone windows are entered in (the operating facility's, SPK-SCHED-008). */
function WindowRow({ window: w, timezone }: { window: Availability; timezone: string | null }) {
  const withdraw = useApiCommand('post', '/availability/{id}/withdraw', {
    invalidate: [AVAILABILITY_KEY],
  });
  const queryClient = useQueryClient();
  const reload = () => {
    withdraw.reset();
    void queryClient.invalidateQueries({ queryKey: AVAILABILITY_KEY });
  };
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const badge = AVAILABILITY_KIND[w.kind];
  const range = formatRange(w.interval.start, w.interval.end, timezone);
  const label = `${badge.label}, ${range}`;
  const submit = () => {
    if (!reason.trim()) {
      setMissing(true);
      return;
    }
    void withdraw
      .submit({ path: { id: w.id }, body: { reason: reason.trim(), expectedRevision: w.revision } })
      .catch(() => undefined);
  };
  return (
    <li aria-label={label}>
      <div className="row-text">
        <StatusBadge tone={badge.tone} label={badge.label} />
        <span>{range}</span>
        {w.note ? <span className="caption">{w.note}</span> : null}
        {w.status === 'withdrawn' ? (
          <span className="caption">
            Withdrawn {w.withdrawnAt ? formatInstant(w.withdrawnAt, timezone) : ''}:{' '}
            {w.withdrawnReason}
          </span>
        ) : null}
      </div>
      {w.status === 'active' ? (
        <Button
          variant="secondary"
          aria-label={`Withdraw ${label}`}
          onClick={() => setOpen((o) => !o)}
        >
          Withdraw
        </Button>
      ) : null}
      {open ? (
        <form
          className="ops-form"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <TextAreaField
            label="Reason for withdrawing"
            value={reason}
            onChange={setReason}
            required
            error={missing ? 'A reason is required.' : undefined}
          />
          <CommandButton type="submit" busy={withdraw.isProcessing}>
            Confirm withdrawal
          </CommandButton>
        </form>
      ) : null}
      {withdraw.error ? (
        <CommandError error={withdraw.error} onRetry={submit} onReload={reload} />
      ) : null}
    </li>
  );
}

function AddWindow({ personId }: { personId: string | null }) {
  const { timezone } = useOperatingFacility();
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [kind, setKind] = useState<'available' | 'unavailable' | ''>('');
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState<Record<string, string>>({});
  const command = useApiCommand('post', '/availability', { invalidate: [AVAILABILITY_KEY] });
  const apiErrors = fieldErrorsOf(command.error);
  const submit = () => {
    // SPK-SCHED-008: a time that happens twice or never on a daylight-saving change is refused.
    const startInput = readZonedInput(start, timezone);
    const endInput = readZonedInput(end, timezone);
    const s = startInput.iso;
    const e = endInput.iso;
    const next: Record<string, string> = {};
    if (startInput.error) next.start = startInput.error;
    else if (!s) next.start = 'Give the start.';
    if (endInput.error) next.end = endInput.error;
    else if (!e) next.end = 'Give the end.';
    if (s && e && s >= e) next.end = 'The end must be after the start.';
    if (!kind) next.kind = 'Choose available or unavailable.';
    setMissing(next);
    if (Object.keys(next).length > 0 || !s || !e || !kind) return;
    void command
      .submit({
        body: {
          ...(personId ? { personId } : {}),
          interval: { start: s, end: e },
          kind,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      })
      .catch(() => undefined);
  };
  return (
    <form
      className="ops-form"
      aria-label="Add an availability window"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <h4>Add a window</h4>
      <TextField
        label="Starts"
        type="datetime-local"
        value={start}
        onChange={setStart}
        hint={inputZoneHint(timezone)}
        required
        error={missing.start ?? apiErrors['interval.start']}
      />
      <TextField
        label="Ends"
        type="datetime-local"
        value={end}
        onChange={setEnd}
        hint={inputZoneHint(timezone)}
        required
        error={missing.end ?? apiErrors['interval.end'] ?? apiErrors.interval}
      />
      <SelectField
        label="Kind"
        value={kind}
        onChange={(v) => setKind(v as 'available' | 'unavailable' | '')}
        placeholder="Choose"
        options={[
          { value: 'available', label: 'Available' },
          { value: 'unavailable', label: 'Unavailable' },
        ]}
        error={missing.kind}
      />
      <TextField label="Note (optional)" value={note} onChange={setNote} />
      <CommandButton type="submit" busy={command.isProcessing}>
        Add window
      </CommandButton>
      {command.error && Object.keys(apiErrors).length === 0 ? (
        <CommandError error={command.error} onRetry={submit} />
      ) : null}
      {command.data ? (
        <CommandSuccess label={`${AVAILABILITY_KIND[command.data.kind].label} window added`} />
      ) : null}
    </form>
  );
}
