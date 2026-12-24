/**
 * SCR-S-49 Support case (SPK-SUPPORT-001, SPK-SUPPORT-002, SPK-SUPPORT-003). One case from
 * `GET /v1/cases/{id}`: owner, category, priority, subject, related records, origin, the history
 * timeline, linked actions and the resolution.
 *
 * - The front desk works here every day (SPK-UX-010): every word on the page is plain, and the codes
 *   the API takes stay in the requests. A question that was answered is resolved with one sentence:
 *   that outcome is the one offered first. "Something was done" needs something on the case that
 *   was done (the API's rule, SPK-SUPPORT-003); the page says so before anything is sent.
 * - Lifecycle steps are exactly the case's `allowedEvents`; resolving records a resolution kind and
 *   summary. Every change carries the case's expected revision and an idempotency key per intent;
 *   STALE_REVISION offers "Reload" and keeps what was typed.
 * - A note is history only and never a refund, permission change or transfer (SPK-SUPPORT-003);
 *   real actions are the owning module's commands, linked here with their operation as evidence.
 * - A related record or origin exception in recovery is shown beside the case (its own state,
 *   read from its owning module, `AffectedRecordState.tsx`), so resolving the case is never
 *   mistaken for recovering the record. SCR-S-49 recovery state ("not closable as resolved"):
 *   while one is in recovery, a notice beside Resolve and Close names each record and its state,
 *   and resolving or closing needs an explicit acknowledgment with a reason. The API enforces the
 *   same for the case's operations in `recovery_required` (SUP-04: RESOURCE_CONFLICT
 *   `RELATED_RECORD_IN_RECOVERY`, listing them): the refused operations join the notice, and the
 *   acknowledged command sends `acknowledgeOpenRecovery: true` with the reason, which the API
 *   audits. Closing with an action whose outcome is unknown is refused by the API
 *   (`ACTION_OUTCOME_UNKNOWN`, nextAction `settle_case_action`), shown with its code and the
 *   actions it names. A linked action with an unknown outcome says so and is never repeated; a
 *   viewer whose role holds `exceptions.manage` records its outcome from the owning module's
 *   records (`POST /v1/cases/{id}/actions/{actionId}/settle`: succeeded with the executed
 *   command's operation or audit record, or failed, and a reason), which is what lets the case
 *   close. The outcome is reported above the list, because the settle form closes with it.
 * - How the case was opened (`openedVia`): a customer's own request (SPK-SUPPORT-002) says so; the
 *   customer sees its status, never notes, the owner or internal details. Who sent it is named apart
 *   from the person it is about (a parent writes about a child), and a request about a payment that
 *   names a registration opens as a refund request. A subject merged into
 *   another record links to the surviving record (SPK-IAM-007). People are named from
 *   `GET /v1/person-names`; times are in the case's facility zone (`GET /v1/facilities`).
 * - The case's audit history is offered to roles that may read the audit log.
 * - Offline the case is read-only. A case the viewer may not see is shown as not available.
 */
import type { Schema } from '@sportspark/api-client';
import { ActorName } from '../../features/operations/ActorName';
import { useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { PersonName, usePeopleNames } from '../../features/people/names';
import { PersonReferenceField, referenceError } from '../../features/people/PersonReferenceField';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, CommandSuccess, fieldErrorsOf } from '../../ui/CommandFeedback';
import { Facts, RadioGroup, SelectField, TextAreaField, TextField } from '../../ui/FormFields';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { RecordRef, isUuid } from '../../ui/RecordRef';
import { StateView } from '../../ui/StateView';
import { StatusBadge, type StatusTone, plainWords } from '../../ui/StatusBadge';
import { actionLabel, codeLabel, queueLabel, withoutCodes } from '../../ui/codes';
import { formatDateTime } from '../../ui/time';
import {
  AffectedRecordState,
  useRecordsInRecovery,
  type RecordInRecovery,
} from '../today/AffectedRecordState';
import { AUDIT_VIEW_ACTION, AuditHistory } from '../today/AuditHistory';
import { EXCEPTION_STATUS_TONE } from '../today/exception-actions';
import { useFacilityDirectory } from '../today/useFacilityDirectory';
import {
  CASES_KEY,
  CASE_DEEDS,
  CASE_EVENT_LABELS,
  CASE_KEY,
  CASE_PRIORITY_TONE,
  CASE_STATUS_TONE,
  CASE_STATUS_WORDS,
  EVERYDAY_RESOLUTION,
  RESOLUTION_KINDS,
  caseRecordLabel,
  resolutionLabel,
  teamOptions,
  type CaseEvent,
  type CaseResolutionKind,
} from './support';

import { PageHeader } from '../../ui/Page';
type CaseDetail = Schema<'CaseDetail'>;
type CaseAction = Schema<'CaseAction'>;

const ACTION_TONE: Record<CaseAction['status'], StatusTone> = {
  requested: 'pending',
  succeeded: 'success',
  failed: 'danger',
  unknown: 'warning',
};

const ACTION_WORDS: Record<CaseAction['status'], string> = {
  requested: 'in progress',
  succeeded: 'done',
  failed: 'not done',
  unknown: 'not known yet',
};

const EXCEPTION_WORDS: Readonly<Record<string, string>> = {
  open: 'open',
  acknowledged: 'being worked on',
  resolved: 'done',
  closed: 'closed',
  unresolved: 'open',
};

function OriginException({ id }: { id: string }) {
  const exception = useApiQuery({ path: '/exceptions/{id}', request: { path: { id } } });
  return (
    <p>
      Opened for <Link to={`/today/exceptions/${id}`}>a task on Today</Link>
      {exception.data ? (
        <>
          {' '}
          <StatusBadge
            tone={EXCEPTION_STATUS_TONE[exception.data.status]}
            label={`Task: ${EXCEPTION_WORDS[exception.data.status] ?? exception.data.status}`}
          />
        </>
      ) : exception.error ? (
        <span className="caption"> (its state is not available to you)</span>
      ) : null}
    </p>
  );
}

const OPENED_VIA_TEXT: Record<CaseDetail['openedVia'], string> = {
  staff: 'By staff',
  customer: 'As the customer’s own request',
  hook: 'For a task or an access dispute',
};

function Subject({ item }: { item: CaseDetail }) {
  const personId = item.subject.personId;
  const canonical = item.subject.canonicalPersonId;
  const names = usePeopleNames([personId, canonical]);
  if (!personId) return <span>None</span>;
  return (
    <span>
      <PersonName id={personId} names={names} />
      {canonical && canonical !== personId ? (
        <>
          {' '}
          (merged into <PersonName id={canonical} names={names} />)
        </>
      ) : null}
    </span>
  );
}

/**
 * What to do with a customer's own request, true for the status it has now: once it was answered or
 * ended it is off Today, and a reply from the customer brings it back.
 */
const REQUEST_WORDS: Record<CaseDetail['status'], string> = {
  open: 'Call or email them with the answer (choose their name under “Sent by” for their contact details), then choose “Wait for the customer” or “Resolve”: that also takes the request off Today.',
  waiting_internal:
    'Call or email them with the answer (choose their name under “Sent by” for their contact details), then choose “Wait for the customer” or “Resolve”: that also takes the request off Today.',
  waiting_customer: 'It is off Today, and comes back when they reply in the app.',
  resolved: 'It is off Today, and opens again when they reply in the app.',
  closed: '',
};

/**
 * The same requests as on Finance › Refund requests: about a payment, naming a registration. The
 * place and the money are decided there, in one step with the request.
 */
function mayBeRefundRequest(item: CaseDetail): boolean {
  return (
    item.category === 'payment' &&
    item.allowedEvents.includes('resolve') &&
    item.relatedRecords.some((r) => r.type === 'enrollment')
  );
}

function CaseFacts({ item }: { item: CaseDetail }) {
  const facilities = useFacilityDirectory();
  const zone = facilities.timezone(item.facilityId);
  const owner = usePeopleNames([item.owner.personId]);
  const byCustomer = item.openedVia === 'customer';
  const sender = byCustomer ? (item.openedBy.personId ?? null) : null;
  const senderNames = usePeopleNames([sender]);
  return (
    <>
      <span className="actions-row">
        <StatusBadge
          tone={CASE_STATUS_TONE[item.status]}
          label={`Status: ${CASE_STATUS_WORDS[item.status]}`}
        />
        <StatusBadge
          tone={CASE_PRIORITY_TONE[item.priority]}
          label={`Priority: ${item.priority}`}
        />
        {byCustomer ? <StatusBadge tone="info" label="Customer request" /> : null}
        {item.overdue ? <StatusBadge tone="danger" label="Overdue" /> : null}
      </span>
      {byCustomer ? (
        <p className="caption">
          The customer sent this request. They see only its status, never what staff write here.{' '}
          {REQUEST_WORDS[item.status]}
        </p>
      ) : null}
      {mayBeRefundRequest(item) ? (
        <p className="caption">
          Is it to cancel a place, or for money back?{' '}
          <Link to={`/finance/refund-requests/${item.id}`}>Open it as a refund request</Link>: the
          place, the money and this request are settled there together.
        </p>
      ) : null}
      {item.description ? <p>{item.description}</p> : null}
      <Facts
        label="Case"
        items={[
          ['Category', codeLabel(item.category)],
          [byCustomer ? 'Who it is about' : 'Customer', <Subject key="subject" item={item} />],
          ...(item.subject.householdId
            ? ([
                [
                  'Household',
                  <Link key="household" to={`/people/households/${item.subject.householdId}`}>
                    Open the household
                  </Link>,
                ],
              ] satisfies [string, ReactNode][])
            : []),
          ['Facility', facilities.name(item.facilityId) ?? 'All facilities'],
          ['Team', item.owner.queue ? queueLabel(item.owner.queue) : 'None'],
          [
            'Who works on it',
            item.owner.personId ? (
              <PersonName key="owner" id={item.owner.personId} names={owner} />
            ) : (
              'Nobody yet'
            ),
          ],
          ['Due', item.dueAt ? formatDateTime(item.dueAt, zone) : 'No due time'],
          [
            byCustomer ? 'Sent by' : 'Opened by',
            sender ? (
              <PersonName key="by" id={sender} names={senderNames} />
            ) : (
              <ActorName key="by" actor={item.openedBy} />
            ),
          ],
          ['How it was opened', OPENED_VIA_TEXT[item.openedVia]],
          ['Opened', formatDateTime(item.createdAt, zone)],
          ['Last change', formatDateTime(item.updatedAt, zone)],
        ]}
      />
      {item.origin?.type === 'operational_exception' ? (
        <OriginException id={item.origin.id} />
      ) : null}
      {item.origin?.type === 'access_review' ? (
        <p>
          Opened for <Link to={`/people/access-reviews/${item.origin.id}`}>an access dispute</Link>.
        </p>
      ) : null}
      {item.resolution ? (
        <p>
          Resolved: <strong>{resolutionLabel(item.resolution.kind)}</strong>.{' '}
          {item.resolution.summary}
        </p>
      ) : null}
      <section aria-labelledby="related-title">
        <h3 id="related-title">What it is about</h3>
        {item.relatedRecords.length === 0 ? (
          <p>No payment, registration or other record was named.</p>
        ) : (
          <ul className="list" aria-label="What it is about">
            {item.relatedRecords.map((r) => (
              <li key={`${r.type}-${r.id}`}>
                <RecordRef type={r.type} id={r.id} label={caseRecordLabel(r.type)} />
                <AffectedRecordState type={r.type} id={r.id} label={caseRecordLabel(r.type)} />
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

type CaseHistoryEvent = CaseDetail['events'][number];

/** One line of the history in words. */
function historyWords(event: CaseHistoryEvent): string {
  switch (event.kind) {
    case 'status':
      if (!event.toStatus) return 'Status changed';
      return event.fromStatus
        ? `Changed from ${CASE_STATUS_WORDS[event.fromStatus]} to ${CASE_STATUS_WORDS[event.toStatus]}`
        : 'Opened';
    // SUP-06: the customer's own reply; they read back their replies, never notes.
    case 'customer_reply':
      return 'Reply from the customer (visible to them)';
    case 'note':
      return 'Note';
    case 'assignment':
      return 'Handed over';
    case 'update':
      return 'Details changed';
    case 'action_link':
      return 'Something done was added';
  }
}

function CaseHistory({ item }: { item: CaseDetail }) {
  const facilities = useFacilityDirectory();
  const zone = facilities.timezone(item.facilityId);
  return (
    <section className="panel" aria-labelledby="case-history-title">
      <h3 id="case-history-title">History</h3>
      <ol className="list" aria-label="Case history">
        {item.events.map((e) => (
          <li key={e.id}>
            <div className="row-text">
              <span className="row-title">{historyWords(e)}</span>
              <span className="caption">
                {formatDateTime(e.occurredAt, zone)} · <ActorName actor={e.actor} />
                {Array.isArray(e.details['acknowledgedOpenRecovery'])
                  ? ' · ended although something it is about was not put right yet (confirmed)'
                  : ''}
              </span>
              {e.body ? <span>{e.body}</span> : null}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** Recording an unknown outcome is the exception workflow's (the API also checks the queue). */
export const SETTLE_CASE_ACTION_PERMISSION = 'exceptions.manage';

const SETTLE_OUTCOMES = [
  {
    value: 'succeeded',
    label: 'It went through: the records show it',
  },
  { value: 'failed', label: 'It did not: the records show that nothing changed' },
] as const;

/**
 * Record the outcome of a linked action whose outcome is unknown, from the owning module's records
 * (SPK-SUPPORT-003, §4.11). It never re-runs the command. "succeeded" names the executed command
 * by its operation or audit record (the API checks it is this action's command); "failed" needs
 * only the reason. One idempotency key per intent; the action's revision is sent as expected.
 */
function SettleCaseActionForm({
  item,
  action,
  onSettled,
}: {
  item: CaseDetail;
  action: CaseAction;
  onSettled: (message: string) => void;
}) {
  const { online } = useApp();
  const [outcome, setOutcome] = useState('');
  const [operationId, setOperationId] = useState('');
  const [auditRecordId, setAuditRecordId] = useState('');
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const settle = useApiCommand('post', '/cases/{id}/actions/{actionId}/settle', {
    invalidate: [CASE_KEY, CASES_KEY],
  });
  const reload = useReload([settle.reset]);
  const apiErrors = fieldErrorsOf(settle.error);
  const submit = () => {
    const problems: Record<string, string> = {};
    const op = operationId.trim().toLowerCase();
    const audit = auditRecordId.trim().toLowerCase();
    if (!outcome) problems['outcome'] = 'Choose what the records show.';
    if (op && !isUuid(op)) problems['operationId'] = 'Enter the whole reference (36 characters).';
    if (audit && !isUuid(audit)) {
      problems['auditRecordId'] = 'Enter the whole reference (36 characters).';
    }
    if (outcome === 'succeeded' && !op && !audit) {
      problems['operationId'] = 'Give the reference of what was done, or of its audit entry.';
    }
    if (!reason.trim()) problems['reason'] = 'Write how you know.';
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    void settle
      .submit({
        path: { id: item.id, actionId: action.id },
        body: {
          outcome: outcome as 'succeeded' | 'failed',
          expectedRevision: action.revision,
          reason: reason.trim(),
          ...(op ? { operationId: op } : {}),
          ...(audit ? { auditRecordId: audit } : {}),
        },
      })
      .then((r) =>
        onSettled(
          `Written down. ${actionLabel(r.action.actionId)}: ${ACTION_WORDS[r.action.status]}.`,
        ),
      )
      .catch(() => undefined);
  };
  return (
    <form
      noValidate
      className="form"
      aria-label={`How it ended: ${actionLabel(action.actionId)}`}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <RadioGroup
        legend="What the records show"
        name={`settle-case-action-${action.id}`}
        required
        value={outcome}
        onChange={setOutcome}
        error={errors['outcome'] ?? apiErrors['outcome']}
        options={SETTLE_OUTCOMES}
      />
      <TextField
        label="Reference of what was done"
        hint="Needed when it went through, unless you give the audit entry below."
        value={operationId}
        onChange={setOperationId}
        error={errors['operationId'] ?? apiErrors['operationId']}
      />
      <TextField
        label="Reference of its audit entry"
        value={auditRecordId}
        onChange={setAuditRecordId}
        error={errors['auditRecordId'] ?? apiErrors['auditRecordId']}
      />
      <TextAreaField
        label="How you know"
        required
        value={reason}
        onChange={setReason}
        error={errors['reason'] ?? apiErrors['reason']}
        maxLength={2000}
      />
      <Button type="submit" busy={settle.isProcessing} disabled={!online}>
        Write down how it ended
      </Button>
      <CommandError error={settle.error} onRetry={submit} onReload={reload} />
    </form>
  );
}

function CaseActions({ item }: { item: CaseDetail }) {
  const permissions = usePermissions();
  const zone = useFacilityDirectory().timezone(item.facilityId);
  // Reported here: once the outcome is recorded the action is no longer unknown and its form goes.
  const [settled, setSettled] = useState<string | null>(null);
  const maySettle =
    permissions.isPermitted(SETTLE_CASE_ACTION_PERMISSION, item.facilityId) === true;
  return (
    <section className="panel" aria-labelledby="case-actions-title">
      <h3 id="case-actions-title">What was done</h3>
      <CommandSuccess message={settled} />
      {item.actions.length === 0 ? (
        <p>Nothing has been added yet, for example a refund.</p>
      ) : (
        <ul className="list" aria-label="What was done">
          {item.actions.map((a) => (
            <li key={a.id} id={`case-action-${a.id}`}>
              <div className="row-text">
                <span
                  className="row-title"
                  title={a.commandOperationId ? `Reference ${a.commandOperationId}` : undefined}
                >
                  {actionLabel(a.actionId)}
                </span>
                <span className="caption">
                  {a.via === 'helper' ? 'Done from this case' : 'Added to this case'} ·{' '}
                  <ActorName actor={a.actor} /> · {formatDateTime(a.requestedAt, zone)}
                </span>
                {a.record ? (
                  <RecordRef
                    type={a.record.type}
                    id={a.record.id}
                    label={caseRecordLabel(a.record.type)}
                  />
                ) : null}
                {a.note ? <span>{a.note}</span> : null}
                {a.error ? (
                  <span className="error-text" data-error-code={a.error.code}>
                    {withoutCodes(a.error.message)}
                  </span>
                ) : null}
                {a.status === 'unknown' ? (
                  <span className="caption">
                    It is not known yet whether this went through. Do not do it again.
                    {maySettle
                      ? ' Write down how it ended once the records show it: only then can the case be closed.'
                      : ' A general manager or support operator writes down how it ended: only then can the case be closed.'}
                  </span>
                ) : null}
                {a.status === 'unknown' && maySettle ? (
                  <SettleCaseActionForm item={item} action={a} onSettled={setSettled} />
                ) : null}
              </div>
              <StatusBadge tone={ACTION_TONE[a.status]} label={ACTION_WORDS[a.status]} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function useReload(resets: (() => void)[]) {
  const queryClient = useQueryClient();
  return () => {
    resets.forEach((r) => r());
    void queryClient.invalidateQueries({ queryKey: CASE_KEY });
  };
}

/** Exception states that are still being worked: the origin is not recovered yet. */
const OPEN_EXCEPTION_STATES: ReadonlySet<string> = new Set(['open', 'acknowledged', 'unresolved']);

/** Related records and the origin exception still in recovery (SCR-S-49 recovery state). */
function useCaseRecovery(item: CaseDetail): { inRecovery: RecordInRecovery[]; checking: boolean } {
  const records = useRecordsInRecovery(item.relatedRecords);
  const originId = item.origin?.type === 'operational_exception' ? item.origin.id : null;
  const origin = useApiQuery({
    path: '/exceptions/{id}',
    request: { path: { id: originId ?? '' } },
    enabled: originId !== null,
  });
  const inRecovery = records.inRecovery.map((r) => ({ ...r, label: caseRecordLabel(r.type) }));
  if (originId !== null && origin.data && OPEN_EXCEPTION_STATES.has(origin.data.status)) {
    inRecovery.push({
      label: 'The task on Today',
      type: 'operational_exception',
      id: originId,
      state: origin.data.status,
    });
  }
  return {
    inRecovery,
    checking: records.checking || (originId !== null && origin.isPending),
  };
}

const ENDING_EVENTS: ReadonlySet<CaseEvent> = new Set(['resolve', 'close']);

/** What is still wrong with a record the case is about. */
const RECOVERY_WORDS: Readonly<Record<string, string>> = {
  recovery_required: 'somebody has to finish it',
  unknown: 'it is not known yet whether it went through',
  open: 'nobody has started on it',
  acknowledged: 'somebody is working on it',
  unresolved: 'not done',
};

function recoverySignature(records: readonly RecordInRecovery[]): string {
  return records.map((r) => `${r.type}:${r.id}:${r.state}`).join('|');
}

/** The linked actions the API named when it refused to close with an unknown outcome. */
export function unsettledActionIds(error: unknown): string[] {
  const e = error as { code?: unknown; details?: unknown } | null | undefined;
  if (!e || e.code !== 'RESOURCE_CONFLICT') return [];
  const details = e.details as { code?: unknown; caseActionIds?: unknown } | null | undefined;
  if (details?.code !== 'ACTION_OUTCOME_UNKNOWN' || !Array.isArray(details.caseActionIds)) {
    return [];
  }
  return details.caseActionIds.filter((id): id is string => typeof id === 'string');
}

/** SUP-04: the operations the API listed when it refused to end the case while they recover. */
export function refusedRecoveryOperations(error: unknown): RecordInRecovery[] {
  const e = error as { code?: unknown; details?: unknown } | null | undefined;
  if (!e || e.code !== 'RESOURCE_CONFLICT') return [];
  const details = e.details as { code?: unknown; operations?: unknown } | null | undefined;
  if (details?.code !== 'RELATED_RECORD_IN_RECOVERY' || !Array.isArray(details.operations)) {
    return [];
  }
  return details.operations.flatMap((o: unknown) => {
    const op = o as { operationId?: unknown; kind?: unknown; status?: unknown };
    if (typeof op.operationId !== 'string') return [];
    return [
      {
        label: typeof op.kind === 'string' ? actionLabel(op.kind) : 'Something that was started',
        type: 'operation',
        id: op.operationId,
        state: typeof op.status === 'string' ? op.status : 'recovery_required',
      },
    ];
  });
}

function mergeRecovery(
  a: readonly RecordInRecovery[],
  b: readonly RecordInRecovery[],
): RecordInRecovery[] {
  const seen = new Set(a.map((r) => `${r.type}:${r.id}`));
  return [...a, ...b.filter((r) => !seen.has(`${r.type}:${r.id}`))];
}

function RecoveryNotice({
  records,
  acknowledged,
  onAcknowledge,
  error,
  reason,
  onReason,
  reasonError,
}: {
  records: readonly RecordInRecovery[];
  acknowledged: boolean;
  onAcknowledge: (value: boolean) => void;
  error: string | undefined;
  reason: string;
  onReason: (value: string) => void;
  reasonError: string | undefined;
}) {
  return (
    <div className="notice" role="group" aria-labelledby="case-recovery-title">
      <p id="case-recovery-title">
        <StatusBadge tone="warning" label="Not put right yet" />
      </p>
      <ul className="list" aria-label="Not put right yet">
        {records.map((r) => (
          <li key={`${r.type}-${r.id}`} title={`Reference ${r.id}`}>
            {r.label}: {RECOVERY_WORDS[r.state] ?? plainWords(r.state)}
          </li>
        ))}
      </ul>
      <p className="caption">
        Ending this case does not put them right. Wait until that is done, or confirm below that the
        case ends before it is.
      </p>
      <label className="choice">
        <input
          type="checkbox"
          checked={acknowledged}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? 'case-recovery-error' : undefined}
          onChange={(event) => onAcknowledge(event.target.checked)}
        />
        I know that this is not put right yet, and the case can end anyway
      </label>
      {error ? (
        <p id="case-recovery-error" className="error-text" role="alert">
          {error}
        </p>
      ) : null}
      {acknowledged ? (
        <TextAreaField
          label="Why the case may end now"
          required
          hint="Kept with your name in the history that managers read."
          value={reason}
          onChange={onReason}
          error={reasonError}
          maxLength={1500}
        />
      ) : null}
    </div>
  );
}

/**
 * What this person can add to the case as done by hand. The API checks it by the reference of the
 * finished command, which only the audit log keeps: a role that cannot read that log has no way to
 * give one, so the page does not send it looking.
 */
function useCaseDeeds(item: CaseDetail): { value: string; label: string }[] {
  const permissions = usePermissions();
  if (permissions.isPermitted(AUDIT_VIEW_ACTION) !== true) return [];
  return CASE_DEEDS.filter((id) => permissions.isPermitted(id, item.facilityId) === true).map(
    (id) => ({ value: id, label: actionLabel(id) }),
  );
}

/** Why "Something was done" cannot be chosen yet, and what to do instead. */
function nothingDoneWords(mayAdd: boolean): string {
  const add = mayAdd ? 'Add it under “Add something you did”, or choose' : 'Choose';
  return `This needs something that was done and is on the case, such as a refund made for it. There is none yet. ${add} “The question was answered” and write what you did.`;
}

function TransitionPanel({ item }: { item: CaseDetail }) {
  const { online } = useApp();
  const recovery = useCaseRecovery(item);
  const nothingDoneText = nothingDoneWords(useCaseDeeds(item).length > 0);
  // Operations the API reported in recovery when it refused to end the case (SUP-04).
  const [refused, setRefused] = useState<RecordInRecovery[]>([]);
  const inRecovery = mergeRecovery(recovery.inRecovery, refused);
  const signature = recoverySignature(inRecovery);
  // The acknowledgment covers exactly the records and states shown; a change asks again.
  const [acknowledgedFor, setAcknowledgedFor] = useState<string | null>(null);
  const acknowledged = inRecovery.length > 0 && acknowledgedFor === signature;
  const [ackReason, setAckReason] = useState('');
  const offersEnding = item.allowedEvents.some((e) => ENDING_EVENTS.has(e));
  const [kind, setKind] = useState<string>(EVERYDAY_RESOLUTION);
  const [summary, setSummary] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [success, setSuccess] = useState<string | null>(null);
  const [lastEvent, setLastEvent] = useState<CaseEvent | null>(null);
  const transition = useApiCommand('post', '/cases/{id}/transition', {
    invalidate: [CASE_KEY, CASES_KEY],
  });
  const reload = useReload([transition.reset]);
  const apiErrors = fieldErrorsOf(transition.error);
  // SPK-SUPPORT-003: the API takes this outcome only with something done on the case; said here
  // first, in words, and nothing is sent that it would refuse.
  const nothingDone =
    kind === 'action_taken' && !item.actions.some((action) => action.status === 'succeeded');
  const run = (event: CaseEvent) => {
    setSuccess(null);
    setLastEvent(event);
    const problems: Record<string, string> = {};
    if (event === 'resolve') {
      if (nothingDone) problems['kind'] = nothingDoneText;
      if (!summary.trim()) problems['summary'] = 'Write in a sentence what you answered or did.';
    }
    const ending = ENDING_EVENTS.has(event);
    const acknowledging = ending && inRecovery.length > 0;
    if (ending && recovery.checking) {
      problems['recovery'] = 'One moment: what this case is about is still loading.';
    } else if (acknowledging && !acknowledged) {
      problems['recovery'] = 'Confirm that the case can end although this is not put right yet.';
    } else if (acknowledging && !ackReason.trim()) {
      problems['ackReason'] = 'Write why the case can end now.';
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    // §4.9: the acknowledgment's reason names what is still in recovery, for the audit record.
    const reason = acknowledging
      ? `${ackReason.trim()}. Still in recovery: ${inRecovery
          .map((r) => `${r.type} ${r.id} (${r.state})`)
          .join(', ')}`.slice(0, 2000)
      : undefined;
    void transition
      .submit({
        path: { id: item.id },
        body: {
          event,
          expectedRevision: item.revision,
          ...(event === 'resolve'
            ? { resolution: { kind: kind as CaseResolutionKind, summary: summary.trim() } }
            : {}),
          ...(acknowledging ? { acknowledgeOpenRecovery: true, reason } : {}),
        },
      })
      .then((next) => {
        // What was typed goes with "Resolve" only: "Saved" must not read as if it were kept.
        const unkept = event !== 'resolve' && summary.trim() !== '';
        setSuccess(
          `Saved. The case is now ${CASE_STATUS_WORDS[next.status]}.${unkept ? ' What you wrote under “What you answered or did” is not kept yet: copy it to a note, or resolve the case with it.' : ''}`,
        );
        setRefused([]);
        setAckReason('');
        if (event === 'resolve') {
          setKind(EVERYDAY_RESOLUTION);
          setSummary('');
        }
      })
      .catch((error: unknown) => {
        const operations = refusedRecoveryOperations(error);
        if (operations.length > 0) setRefused(operations);
      });
  };
  if (item.allowedEvents.length === 0) {
    return (
      <section className="panel" aria-labelledby="transition-title">
        <h3 id="transition-title">Status</h3>
        <CommandSuccess message={success} />
        <p>This case is finished.</p>
      </section>
    );
  }
  return (
    <section className="panel" aria-labelledby="transition-title">
      <h3 id="transition-title">Status</h3>
      {item.allowedEvents.includes('resolve') ? (
        <div className="form">
          <SelectField
            label="How it ended"
            hint={nothingDone && !errors['kind'] ? nothingDoneText : undefined}
            options={RESOLUTION_KINDS}
            value={kind}
            onChange={(next) => {
              setKind(next);
              setErrors(({ kind: _kind, ...rest }) => rest);
            }}
            error={errors['kind'] ?? apiErrors['resolution.kind']}
          />
          <TextAreaField
            label="What you answered or did"
            hint="Needed to resolve, and kept only then. Only staff read it."
            value={summary}
            onChange={setSummary}
            error={errors['summary'] ?? apiErrors['resolution.summary']}
            maxLength={2000}
          />
        </div>
      ) : null}
      {offersEnding && inRecovery.length > 0 ? (
        <RecoveryNotice
          records={inRecovery}
          acknowledged={acknowledged}
          onAcknowledge={(value) => {
            setAcknowledgedFor(value ? signature : null);
            setErrors((current) => {
              const next = { ...current };
              delete next['recovery'];
              return next;
            });
          }}
          error={errors['recovery']}
          reason={ackReason}
          onReason={setAckReason}
          reasonError={errors['ackReason']}
        />
      ) : offersEnding && recovery.checking ? (
        <p className="caption">Checking what this case is about…</p>
      ) : errors['recovery'] ? (
        <p className="error-text" role="alert">
          {errors['recovery']}
        </p>
      ) : null}
      <div className="actions-row">
        {item.allowedEvents.map((event) => (
          <Button
            key={event}
            variant={event === 'resolve' ? 'primary' : 'secondary'}
            busy={transition.isProcessing}
            disabled={!online}
            onClick={() => run(event)}
          >
            {CASE_EVENT_LABELS[event]}
          </Button>
        ))}
      </div>
      <CommandSuccess message={success} />
      <CommandError
        error={transition.error}
        onRetry={lastEvent ? () => run(lastEvent) : undefined}
        onReload={reload}
      />
      <UnsettledActions item={item} ids={unsettledActionIds(transition.error)} />
    </section>
  );
}

/** ACTION_OUTCOME_UNKNOWN: the actions whose outcome must be recorded before the case closes. */
function UnsettledActions({ item, ids }: { item: CaseDetail; ids: readonly string[] }) {
  if (ids.length === 0) return null;
  return (
    <div role="alert" data-testid="unsettled-actions">
      <p>First write down how these ended, under “What was done”:</p>
      <ul className="list" aria-label="Not known yet how it ended">
        {ids.map((id) => {
          const action = item.actions.find((a) => a.id === id);
          return (
            <li key={id}>
              <a href={`#case-action-${id}`}>
                {action ? actionLabel(action.actionId) : 'Something that was done'}
              </a>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function NotePanel({ item }: { item: CaseDetail }) {
  const { online } = useApp();
  const [body, setBody] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const note = useApiCommand('post', '/cases/{id}/notes', { invalidate: [CASE_KEY] });
  const submit = () => {
    setSuccess(null);
    if (!body.trim()) {
      setError('Write the note.');
      return;
    }
    setError(null);
    void note
      .submit({ path: { id: item.id }, body: { body: body.trim() } })
      .then(() => {
        setSuccess('Note added to the history.');
        setBody('');
      })
      .catch(() => undefined);
  };
  return (
    <section className="panel" aria-labelledby="note-title">
      <h3 id="note-title">Add a note</h3>
      <p className="caption">
        Notes are for staff only; the customer never reads them. A note changes nothing: a refund, a
        transfer or a change of access is done on its own page.
      </p>
      <form
        noValidate
        className="form"
        aria-label="Add a note"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <TextAreaField label="Note" required value={body} onChange={setBody} error={error} />
        <Button type="submit" busy={note.isProcessing} disabled={!online}>
          Add note
        </Button>
      </form>
      <CommandSuccess message={success} />
      <CommandError error={note.error} onRetry={submit} />
    </section>
  );
}

function AssignPanel({ item }: { item: CaseDetail }) {
  const { online } = useApp();
  const [owner, setOwner] = useState(item.owner.personId ?? '');
  const [queue, setQueue] = useState(item.owner.queue ?? '');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [success, setSuccess] = useState<string | null>(null);
  const assign = useApiCommand('post', '/cases/{id}/assign', { invalidate: [CASE_KEY, CASES_KEY] });
  const reload = useReload([assign.reset]);
  const submit = () => {
    setSuccess(null);
    const problems: Record<string, string> = {};
    if (referenceError(owner, false)) {
      problems['owner'] = 'Choose the person with “Find by name”, or leave this empty.';
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    void assign
      .submit({
        path: { id: item.id },
        body: {
          expectedRevision: item.revision,
          ownerPersonId: owner.trim() ? owner.trim().toLowerCase() : null,
          ownerQueue: queue || null,
        },
      })
      .then(() => setSuccess('Saved.'))
      .catch(() => undefined);
  };
  return (
    <section className="panel" aria-labelledby="assign-title">
      <h3 id="assign-title">Who works on it</h3>
      <form
        noValidate
        className="form"
        aria-label="Assign the case"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <PersonReferenceField
          byName
          label="Person"
          hint="Leave this empty to leave the case to the team."
          value={owner}
          onChange={setOwner}
          error={errors['owner']}
        />
        <SelectField
          label="Team"
          hint="Only the front desk, support operators and general managers can open a case."
          placeholder="No team"
          options={teamOptions(item.owner.queue)}
          value={queue}
          onChange={setQueue}
          error={fieldErrorsOf(assign.error)['ownerQueue']}
        />
        <Button type="submit" busy={assign.isProcessing} disabled={!online}>
          Save
        </Button>
      </form>
      <CommandSuccess message={success} />
      <CommandError error={assign.error} onRetry={submit} onReload={reload} />
    </section>
  );
}

function LinkActionPanel({ item }: { item: CaseDetail }) {
  const { online } = useApp();
  // Closed until asked for: a question that was answered needs none of this.
  const [open, setOpen] = useState(false);
  const options = useCaseDeeds(item);
  const [actionId, setActionId] = useState('');
  const [operationId, setOperationId] = useState('');
  const [note, setNote] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [success, setSuccess] = useState<string | null>(null);
  const link = useApiCommand('post', '/cases/{id}/actions', { invalidate: [CASE_KEY] });
  const submit = () => {
    setSuccess(null);
    const problems: Record<string, string> = {};
    if (!actionId) problems['actionId'] = 'Choose what you did.';
    if (!isUuid(operationId)) {
      problems['operationId'] = 'Enter the whole reference (36 characters).';
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    void link
      .submit({
        path: { id: item.id },
        body: {
          actionId,
          operationId: operationId.trim().toLowerCase(),
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      })
      .then(({ action }) =>
        setSuccess(`Added. ${actionLabel(action.actionId)}: ${ACTION_WORDS[action.status]}.`),
      )
      .catch(() => undefined);
  };
  if (options.length === 0) return null;
  if (!open) {
    return (
      <div className="actions-row">
        <Button variant="secondary" aria-expanded={false} onClick={() => setOpen(true)}>
          Add something you did
        </Button>
      </div>
    );
  }
  return (
    <section className="panel" aria-labelledby="link-title">
      <h3 id="link-title">Add something you did</h3>
      <p className="caption">
        Only for something you did yourself for this customer on another page. Adding it here does
        not do it again.
      </p>
      <form
        noValidate
        className="form"
        aria-label="Add something you did"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <SelectField
          label="What you did"
          required
          placeholder="Choose what you did"
          options={options}
          value={actionId}
          onChange={setActionId}
          error={errors['actionId']}
        />
        <TextField
          label="Its reference"
          required
          hint="36 characters. The pages do not show it: ask whoever looks after the system. Without it, resolve the case as a question that was answered and write what you did."
          value={operationId}
          onChange={setOperationId}
          error={errors['operationId']}
        />
        <TextField label="Note" value={note} onChange={setNote} />
        <Button type="submit" busy={link.isProcessing} disabled={!online}>
          Add it
        </Button>
      </form>
      <CommandSuccess message={success} />
      <CommandError error={link.error} onRetry={submit} />
    </section>
  );
}

function CaseView({ item }: { item: CaseDetail }) {
  const { online } = useApp();
  const facilities = useFacilityDirectory();
  return (
    <>
      <h3>{item.title}</h3>
      <CaseFacts item={item} />
      {!online ? (
        <p className="caption">Offline: this case is read-only until you reconnect.</p>
      ) : null}
      <TransitionPanel item={item} />
      <CaseHistory item={item} />
      <CaseActions item={item} />
      <NotePanel item={item} />
      <AssignPanel item={item} />
      <LinkActionPanel item={item} />
      <AuditHistory
        targetType="support_case"
        targetId={item.id}
        zone={facilities.timezone(item.facilityId)}
      />
    </>
  );
}

function CaseQuery({ id }: { id: string }) {
  const item = useApiQuery({ path: '/cases/{id}', request: { path: { id } } });
  return (
    <QueryBoundary
      query={item}
      label="the support case"
      empty={{ title: '', description: '' }}
      unavailableOffline={['changing the case']}
    >
      {(data) => <CaseView item={data} />}
    </QueryBoundary>
  );
}

export function SupportCaseScreen() {
  const { caseId = '' } = useParams();
  return (
    <section aria-labelledby="case-title" className="ia-screen">
      <PageHeader eyebrow="Support" title="Support case" titleId="case-title" />
      <p>
        <Link to="/support/cases">Back to support cases</Link>
      </p>
      {isUuid(caseId) ? <CaseQuery id={caseId} /> : <StateView variant="unavailable" />}
    </section>
  );
}
