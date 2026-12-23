/**
 * One notice: SCR-S-39 step 2 (audience preview and confirmation) while it is composed, then
 * SCR-S-40 delivery status (SPK-COMMS-003 to SPK-COMMS-006, SPK-AT-017, SPK-UX-006, DEC-020,
 * DEC-041).
 *
 * Preview (`GET /v1/notifications/{id}/recipients`): names, basis and a count resolved from
 * current permissions; never contact details (SPK-COMMS-006). Confirming the send
 * (`POST /v1/notifications/{id}/send` with the expected revision) resolves recipients again; any
 * excluded at that recheck are reported by count, not by contact. STALE_REVISION re-previews.
 *
 * Delivery (`GET /v1/notifications/{id}/deliveries`): per recipient (by the name the API gives,
 * SPK-UX-006) and channel the exact states queued, provider accepted, delivered where confirmed,
 * failed, unknown, read, acknowledged (SPK-COMMS-004), with counts per state. A push is never
 * shown as guaranteed delivery. Failed urgent notices reach the Today workspace.
 *
 * Not seen yet (`GET /v1/notifications/{id}/not-seen`): for a notice that should not wait, the
 * people nothing has reached and who have not opened it, with a phone number where this reader may
 * see it. A copy in the app of a person without an account is waiting, never delivered.
 *
 * Retry (`POST /v1/delivery-attempts/{id}/retry`, COM-02): one failed push, email or SMS delivery
 * is retried as a new queued attempt, with a reason, the attempt's expected revision and one
 * idempotency key per intent. It is offered only on a failed external attempt not already
 * retried, for a recipient still authorised, and only when `GET /v1/me/permissions` lists the
 * retry action at the notice's facility; the API re-checks the recipient's authority and refuses
 * an unknown outcome (it may have reached the person), a superseded notice, a revoked recipient
 * or a second retry, shown with its code.
 *
 * Reconcile (`POST /v1/delivery-attempts/{id}/reconcile`, R4-COMMS-AUTOMATION-07, §4.11, §5.11):
 * an external delivery whose outcome is unknown is never retried blindly; staff record what the
 * provider's console or the family confirmed (accepted, delivered or failed) with that evidence and
 * the attempt's expected revision. Offered only on an unknown push, email or SMS attempt when
 * `GET /v1/me/permissions` lists the reconcile action at the notice's facility; a reconciled
 * failure may then be retried. A recipient a newer notice replaced the notice for says so.
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useMemo, useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { Link, useParams } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { AreaTabs, COMMUNICATIONS_TABS } from '../../features/operations/AreaTabs';
import { useFacilityZone } from '../../features/operations/context';
import { CommandError, CommandSuccess } from '../../features/operations/feedback';
import { SelectField, TextAreaField, fieldErrorsOf } from '../../features/operations/fields';
import { formatInstant, humanize } from '../../features/operations/format';
import { useKeyedCommands } from '../../features/operations/commands';
import {
  CHANNEL_LABEL,
  DELIVERY_STATES,
  DELIVERY_STATUS,
  NOTIFICATION_STATUS,
  RECIPIENT_BASIS,
  RECIPIENT_STATUS,
  SUPPRESSION_REASON,
} from '../../features/operations/labels';
import { Button } from '../../ui/Button';
import { CommandButton } from '../../ui/CommandButton';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { queueLabel } from '../../ui/codes';

import { PageHeader } from '../../ui/Page';
type Notification = Schema<'Notification'>;
type Deliveries = Schema<'NotificationDeliveries'>;
type Attempt = Schema<'DeliveryAttempt'>;

const RETRY_ACTION = 'communications.retry_delivery';
const RECONCILE_ACTION = 'communications.reconcile_delivery';
const RECONCILE_OUTCOMES = [
  { value: 'provider_accepted', label: 'The provider accepted it' },
  { value: 'delivered', label: 'It was delivered' },
  { value: 'failed', label: 'It was not delivered' },
] as const;
const DELIVERIES_KEY = ['api', '/notifications/{id}/deliveries'] as const;

export function NotificationScreen() {
  const { notificationId = '' } = useParams();
  return (
    <section aria-labelledby="notification-title">
      <PageHeader
        eyebrow="Business · Communications"
        title="Message"
        titleId="notification-title"
      />
      <AreaTabs label="Communications screens" tabs={COMMUNICATIONS_TABS} />
      <NotificationView notificationId={notificationId} backPath="/communications" />
    </section>
  );
}

export function NotificationView({
  notificationId,
  backPath,
}: {
  notificationId: string;
  backPath: string;
}) {
  const notification = useApiQuery({
    path: '/notifications/{id}',
    request: { path: { id: notificationId } },
  });
  return (
    <>
      <p>
        <Link to={backPath}>All messages</Link>
      </p>
      <QueryBoundary
        query={notification}
        label="the message"
        empty={{ title: '', description: '' }}
        unavailableOffline={['previewing and sending messages']}
      >
        {(n) => (
          <>
            <NotificationSummary notification={n} />
            {n.status === 'dispatched' ? <NotSeen notification={n} /> : null}
            {n.status === 'composed' ? (
              <PreviewAndSend notification={n} />
            ) : (
              <DeliveryStatus notification={n} />
            )}
          </>
        )}
      </QueryBoundary>
    </>
  );
}

function NotificationSummary({ notification: n }: { notification: Notification }) {
  // SPK-SCHED-008: "deliver no earlier than" was entered in the facility's zone; shown in it too.
  const zone = useFacilityZone(n.facilityId);
  const badge = NOTIFICATION_STATUS[n.status];
  return (
    <div className="ops-section">
      <h3>{n.title}</h3>
      <div className="ops-actions">
        <StatusBadge tone={badge.tone} label={badge.label} />
        <StatusBadge
          tone="info"
          label={
            n.category === 'operational' ? 'Essential operational notice' : 'Promotional message'
          }
        />
        {n.protected ? (
          <StatusBadge
            tone="neutral"
            label="Participant-private: recipients re-checked before delivery"
          />
        ) : null}
      </div>
      <p className="caption">
        {humanize(n.kind)}
        {n.scheduledFor
          ? ` · Delivered no earlier than ${formatInstant(n.scheduledFor, zone)}`
          : ''}
        {n.queuedAt ? ` · Queued ${formatInstant(n.queuedAt, zone)}` : ''}
        {n.dispatchedAt ? ` · Dispatched ${formatInstant(n.dispatchedAt, zone)}` : ''}
      </p>
      <p className="cm-body">{n.body}</p>
      {n.detailsBefore || n.detailsAfter ? (
        <dl>
          <dt>Before</dt>
          <dd>{summaryOf(n.detailsBefore)}</dd>
          <dt>After</dt>
          <dd>{summaryOf(n.detailsAfter)}</dd>
        </dl>
      ) : null}
      {n.status === 'suppressed' && n.suppressionReason ? (
        <p>Suppressed: {SUPPRESSION_REASON[n.suppressionReason]}.</p>
      ) : null}
      {n.supersededByNotificationId ? (
        <p>
          Replaced by a{' '}
          <Link to={`/communications/notifications/${n.supersededByNotificationId}`}>
            newer notice
          </Link>
          .
        </p>
      ) : null}
    </div>
  );
}

function summaryOf(details: Notification['detailsBefore']): string {
  if (!details) return 'None';
  const summary = (details as { summary?: unknown }).summary;
  if (typeof summary === 'string') return summary;
  return Object.entries(details)
    .map(
      ([k, v]) =>
        `${humanize(k)}: ${typeof v === 'string' || typeof v === 'number' ? v : JSON.stringify(v)}`,
    )
    .join('; ');
}

function PreviewAndSend({ notification: n }: { notification: Notification }) {
  const zone = useFacilityZone(n.facilityId);
  const queryClient = useQueryClient();
  const preview = useApiQuery({
    path: '/notifications/{id}/recipients',
    request: { path: { id: n.id } },
  });
  const send = useApiCommand('post', '/notifications/{id}/send', {
    invalidate: [
      ['api', '/notifications/{id}'],
      ['api', '/notifications'],
    ],
  });
  const rePreview = () => {
    send.reset();
    void queryClient.invalidateQueries({ queryKey: ['api', '/notifications/{id}'] });
    void queryClient.invalidateQueries({ queryKey: ['api', '/notifications/{id}/recipients'] });
  };
  const confirm = () =>
    void send
      .submit({ path: { id: n.id }, body: { expectedRevision: n.revision } })
      .catch(() => undefined);
  return (
    <section className="ops-section" aria-labelledby="preview-title">
      <h3 id="preview-title">Recipients</h3>
      <QueryBoundary
        query={preview}
        label="recipients"
        agePrefix="Resolved"
        isEmpty={(data) => data.count === 0}
        empty={{
          title: 'This audience resolves to nobody',
          description:
            'Nobody currently holds permission to receive messages for this audience (for example no guardian with receive-messages permission, or no staff in the role at this facility). Change the audience and compose again.',
        }}
        unavailableOffline={['sending']}
      >
        {(data) => (
          <>
            <p data-testid="recipient-count">
              {data.count} recipient{data.count === 1 ? '' : 's'}, resolved from current permissions
              at {formatInstant(data.resolvedAt, zone)}. Contact details are never shown.
            </p>
            <ul className="list" aria-label="Recipients">
              {data.recipients.map((r) => (
                <li key={r.personId}>
                  <span>{r.displayName}</span>
                  <span className="caption">
                    {RECIPIENT_BASIS[r.basis]}
                    {basisWords(r.basisDetail) ? ` (${basisWords(r.basisDetail)})` : ''}
                  </span>
                </li>
              ))}
            </ul>
            <div className="ops-actions">
              <CommandButton busy={send.isProcessing} onClick={confirm}>
                Confirm and send to {data.count}
              </CommandButton>
              <Button variant="secondary" onClick={rePreview}>
                Preview again
              </Button>
            </div>
          </>
        )}
      </QueryBoundary>
      {send.error ? (
        <CommandError
          error={send.error}
          onRetry={confirm}
          onReload={rePreview}
          subject="This message"
        />
      ) : null}
    </section>
  );
}

const NOT_SEEN_REASON: Record<Schema<'NotSeenPerson'>['reason'], string> = {
  no_account: 'No account, so they cannot see it',
  not_opened: 'Has not opened it',
  on_its_way: 'A message to them is on its way',
};

/**
 * SPK-UX-006, SPK-COMMS-004: who has not seen a notice that should not wait, so that staff can call
 * them. The API decides which notices this is for and whose phone number this reader may see.
 */
function NotSeen({ notification: n }: { notification: Notification }) {
  const list = useApiQuery({
    path: '/notifications/{id}/not-seen',
    request: { path: { id: n.id } },
  });
  if (list.error) {
    return (
      <p className="caption" data-testid="not-seen-unavailable">
        The list of people who have not seen this could not be read.{' '}
        <Button variant="secondary" onClick={() => void list.refetch()}>
          Try again
        </Button>
      </p>
    );
  }
  if (!list.data?.worthACall) return null;
  const { people, total } = list.data;
  return (
    <section className="ops-section" aria-labelledby="not-seen-title" data-testid="not-seen">
      <h3 id="not-seen-title">
        {total === 0 ? 'Everyone has seen this' : `Not seen yet: call these people (${total})`}
      </h3>
      {total > 0 ? (
        <ul className="list" aria-label="People who have not seen it">
          {people.map((p) => (
            <li key={p.recipientId}>
              <div className="row-text">
                <span className="row-title">
                  <Link to={`/people/${p.personId}`}>{p.displayName ?? 'Name not on record'}</Link>
                </span>
                <span className="caption">{NOT_SEEN_REASON[p.reason]}</span>
                {p.phones === null ? (
                  <span className="caption">Ask the front desk for their phone number</span>
                ) : p.phones.length === 0 ? (
                  <span className="caption">No phone number on record</span>
                ) : (
                  p.phones.map((phone) => (
                    <a key={phone} href={`tel:${phone}`}>
                      {phone}
                    </a>
                  ))
                )}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {total > people.length ? (
        <p className="caption">
          Showing the first {people.length} of {total}.
        </p>
      ) : null}
    </section>
  );
}

function DeliveryStatus({ notification: n }: { notification: Notification }) {
  const deliveries = useApiQuery({
    path: '/notifications/{id}/deliveries',
    request: { path: { id: n.id } },
  });
  return (
    <section className="ops-section" aria-labelledby="delivery-title">
      <h3 id="delivery-title">Delivery status</h3>
      {n.status === 'queued' ? (
        <CommandSuccess label="Queued">
          <span className="caption">
            Recipients were resolved again at send; delivery is tracked below.
          </span>
        </CommandSuccess>
      ) : null}
      <QueryBoundary
        query={deliveries}
        label="delivery status"
        isEmpty={(data) => data.recipients.length === 0}
        empty={{
          title: 'Nothing queued',
          description:
            'No recipient was resolved for this message, so nothing was queued for delivery.',
        }}
      >
        {(data) => <DeliveryDetail data={data} notification={n} />}
      </QueryBoundary>
      <div className="ops-actions">
        <Button variant="secondary" onClick={() => void deliveries.refetch()}>
          Refresh delivery status
        </Button>
      </div>
    </section>
  );
}

const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The detail of a recipient's basis in words: a staff role reads as the role; a team member's
 * basis is the team entry's record id, which is not words, so it is left out (the basis already
 * says "team member"; walkthrough issue 4).
 */
export function basisWords(detail: string | null): string | null {
  if (!detail || RECORD_ID.test(detail)) return null;
  return queueLabel(detail);
}

/**
 * SPK-COMMS-006 "names and a count, never a shared contact list": a recipient is named by the
 * display name the API gives (never a contact detail), with the basis; one without a name in the
 * directory keeps their position.
 */
function recipientLabel(r: Deliveries['recipients'][number], index: number): string {
  const subjects = r.subjectPersonIds.length;
  const who = r.displayName ?? `Recipient ${index + 1}`;
  const detail = basisWords(r.basisDetail);
  return `${who} (${RECIPIENT_BASIS[r.basis]}${detail ? `: ${detail}` : ''}${
    subjects > 0 ? `, for ${subjects} ${subjects === 1 ? 'person' : 'people'}` : ''
  })`;
}

/** Whether to offer a retry of this attempt (the API still decides). */
function retryable(a: Attempt, data: Deliveries, recipientAuthorized: boolean): boolean {
  return (
    a.status === 'failed' &&
    a.channel !== 'in_app' &&
    recipientAuthorized &&
    a.failureCode !== 'RECIPIENT_REVOKED' &&
    a.failureCode !== 'SUPERSEDED' &&
    data.notification.supersededByNotificationId === null &&
    !data.attempts.some((other) => other.retryOfAttemptId === a.id)
  );
}

function DeliveryDetail({ data, notification }: { data: Deliveries; notification: Notification }) {
  const zone = useFacilityZone(notification.facilityId);
  const permissions = usePermissions();
  const mayRetry = permissions.isPermitted(RETRY_ACTION, notification.facilityId);
  const mayReconcile = permissions.isPermitted(RECONCILE_ACTION, notification.facilityId);
  const commands = useKeyedCommands({ invalidate: [DELIVERIES_KEY] });
  const counts = useMemo(() => {
    const c = new Map<string, number>();
    for (const a of data.attempts) c.set(a.status, (c.get(a.status) ?? 0) + 1);
    return c;
  }, [data.attempts]);
  const revoked = data.recipients.filter((r) => r.status === 'revoked').length;
  const failed = data.attempts.filter((a) => a.status === 'failed').length;
  const unknown = data.attempts.filter((a) => a.status === 'unknown').length;
  return (
    <>
      <ul className="ops-counts" aria-label="Deliveries by state">
        {DELIVERY_STATES.filter((s) => (counts.get(s) ?? 0) > 0).map((s) => (
          <li key={s}>
            <StatusBadge
              tone={DELIVERY_STATUS[s].tone}
              label={`${DELIVERY_STATUS[s].label}: ${counts.get(s)}`}
            />
          </li>
        ))}
      </ul>
      {revoked > 0 ? (
        <p data-testid="recheck-excluded">
          {revoked} recipient{revoked === 1 ? ' was' : 's were'} excluded at the recheck before
          delivery (access changed).
        </p>
      ) : null}
      {unknown > 0 ? (
        <p className="caption" data-testid="unknown-deliveries">
          {unknown} deliver{unknown === 1 ? 'y has' : 'ies have'} an unknown outcome: it may have
          reached the person, so it is not retried. Record what the provider or the family
          confirmed.
          {mayReconcile === false ? ' Recording it is not available to you.' : ''}
        </p>
      ) : null}
      {failed > 0 && mayRetry === false ? (
        <StateView
          variant="unavailable"
          title="Retrying a failed delivery is not available to you"
          description="Ask a general manager or support operator to retry it. Failed essential notices are raised in the Today workspace."
        />
      ) : null}
      <p className="caption">
        A push notification is not proof of delivery: only confirmed deliveries say so.
      </p>
      <ul className="list" aria-label="Recipients and deliveries">
        {data.recipients.map((r, index) => {
          const attempts = data.attempts.filter((a) => a.recipientId === r.id);
          const status = RECIPIENT_STATUS[r.status];
          const name = recipientLabel(r, index);
          return (
            <li key={r.id} aria-label={name}>
              <div className="row-text">
                <span className="row-title">{name}</span>
                <StatusBadge tone={status.tone} label={status.label} />
                {r.revocationReason ? <span className="caption">{r.revocationReason}</span> : null}
                {r.supersededByNotificationId ? (
                  <span className="caption" data-testid="recipient-superseded">
                    Replaced for this person by a newer notice
                  </span>
                ) : null}
                {attempts.length === 0 ? (
                  <span className="caption">No delivery attempt.</span>
                ) : (
                  <ul className="ops-history" aria-label={`Deliveries to ${name}`}>
                    {attempts.map((a) => (
                      <li key={a.id}>
                        {a.retryOfAttemptId ? 'Retry, ' : ''}
                        {CHANNEL_LABEL[a.channel]}:{' '}
                        <StatusBadge
                          tone={DELIVERY_STATUS[a.status].tone}
                          label={
                            a.channel === 'in_app' && a.status === 'queued'
                              ? 'Waiting: no account yet'
                              : DELIVERY_STATUS[a.status].label
                          }
                        />{' '}
                        <span className="caption">
                          queued {formatInstant(a.queuedAt, zone)}
                          {a.acceptedAt ? `, accepted ${formatInstant(a.acceptedAt, zone)}` : ''}
                          {a.deliveredAt ? `, delivered ${formatInstant(a.deliveredAt, zone)}` : ''}
                          {a.readAt ? `, read ${formatInstant(a.readAt, zone)}` : ''}
                          {a.acknowledgedAt
                            ? `, acknowledged ${formatInstant(a.acknowledgedAt, zone)}`
                            : ''}
                          {a.failedAt ? `, failed ${formatInstant(a.failedAt, zone)}` : ''}
                          {a.failureCode ? ` (${humanize(a.failureCode.toLowerCase())})` : ''}
                        </span>
                        {mayRetry && retryable(a, data, r.status === 'authorized') ? (
                          <RetryDelivery
                            attempt={a}
                            label={`${CHANNEL_LABEL[a.channel]} to ${name}`}
                            commands={commands}
                          />
                        ) : null}
                        <RetryOutcome attemptId={a.id} commands={commands} timezone={zone} />
                        {mayReconcile && a.status === 'unknown' && a.channel !== 'in_app' ? (
                          <ReconcileDelivery
                            attempt={a}
                            label={`${CHANNEL_LABEL[a.channel]} to ${name}`}
                            commands={commands}
                          />
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </>
  );
}

/** One failed delivery retried as a new attempt (COM-02, SPK-COMMS-004), with a reason. */
function RetryDelivery({
  attempt,
  label,
  commands,
}: {
  attempt: Attempt;
  label: string;
  commands: ReturnType<typeof useKeyedCommands>;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [missing, setMissing] = useState(false);
  const key = `retry|${attempt.id}`;
  const outcome = commands.outcome(key);
  if (outcome.status === 'success') return null;
  const submit = () => {
    if (!reason.trim()) {
      setMissing(true);
      return;
    }
    setMissing(false);
    void commands.run(key, 'post', '/delivery-attempts/{id}/retry', {
      path: { id: attempt.id },
      body: { reason: reason.trim(), expectedRevision: attempt.revision },
    });
  };
  const reload = () => {
    commands.reset(key);
    void queryClient.invalidateQueries({ queryKey: DELIVERIES_KEY });
  };
  return (
    <div>
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-label={`Retry the failed delivery: ${label}`}
        onClick={() => setOpen((o) => !o)}
      >
        Retry this delivery
      </Button>
      {open ? (
        <form
          className="ops-form"
          aria-label={`Retry the failed delivery: ${label}`}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <TextAreaField
            label="Reason for retrying"
            value={reason}
            onChange={setReason}
            required
            hint="For example: the address was corrected. The recipient's authority is checked again."
            error={missing ? 'A reason is required.' : fieldErrorsOf(outcome.error).reason}
          />
          <CommandButton type="submit" busy={outcome.status === 'pending'}>
            Confirm retry
          </CommandButton>
        </form>
      ) : null}
      {outcome.status === 'error' && outcome.error ? (
        <CommandError
          error={outcome.error}
          onRetry={submit}
          onReload={reload}
          subject="This delivery"
        />
      ) : null}
    </div>
  );
}

/** Record the outcome established for an unknown external delivery (R4-COMMS-AUTOMATION-07). */
function ReconcileDelivery({
  attempt,
  label,
  commands,
}: {
  attempt: Attempt;
  label: string;
  commands: ReturnType<typeof useKeyedCommands>;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [outcomeChoice, setOutcomeChoice] = useState('');
  const [evidence, setEvidence] = useState('');
  const [missing, setMissing] = useState<Record<string, string>>({});
  const key = `reconcile|${attempt.id}`;
  const outcome = commands.outcome(key);
  const apiErrors = fieldErrorsOf(outcome.error);
  if (outcome.status === 'success') {
    const recorded = outcome.data as Attempt;
    return (
      <CommandSuccess
        tone="success"
        label={`Recorded: ${DELIVERY_STATUS[recorded.status].label.toLowerCase()}`}
      >
        <span className="caption">
          The unknown outcome is settled and audited with the evidence.
        </span>
      </CommandSuccess>
    );
  }
  const submit = () => {
    const next: Record<string, string> = {};
    if (!outcomeChoice) next.outcome = 'Choose what was confirmed.';
    if (!evidence.trim()) next.evidence = 'Say what was checked.';
    setMissing(next);
    if (Object.keys(next).length > 0) return;
    void commands.run(key, 'post', '/delivery-attempts/{id}/reconcile', {
      path: { id: attempt.id },
      body: {
        outcome: outcomeChoice as (typeof RECONCILE_OUTCOMES)[number]['value'],
        evidence: evidence.trim(),
        expectedRevision: attempt.revision,
      },
    });
  };
  const reload = () => {
    commands.reset(key);
    void queryClient.invalidateQueries({ queryKey: DELIVERIES_KEY });
  };
  return (
    <div>
      <Button
        variant="secondary"
        aria-expanded={open}
        aria-label={`Record the outcome: ${label}`}
        onClick={() => setOpen((o) => !o)}
      >
        Record the outcome
      </Button>
      {open ? (
        <form
          className="ops-form"
          aria-label={`Record the outcome: ${label}`}
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <SelectField
            label="What was confirmed"
            value={outcomeChoice}
            onChange={setOutcomeChoice}
            options={RECONCILE_OUTCOMES}
            placeholder="Choose…"
            error={missing.outcome ?? apiErrors.outcome}
          />
          <TextAreaField
            label="Evidence"
            value={evidence}
            onChange={setEvidence}
            required
            hint="For example: the provider's console shows it delivered, or the parent says it never arrived. Kept in the audit record."
            error={missing.evidence ?? apiErrors.evidence}
          />
          <CommandButton type="submit" busy={outcome.status === 'pending'}>
            Record the outcome
          </CommandButton>
        </form>
      ) : null}
      {outcome.status === 'error' && outcome.error ? (
        <CommandError
          error={outcome.error}
          onRetry={submit}
          onReload={reload}
          subject="This delivery"
        />
      ) : null}
    </div>
  );
}

function RetryOutcome({
  attemptId,
  commands,
  timezone,
}: {
  attemptId: string;
  commands: ReturnType<typeof useKeyedCommands>;
  timezone: string | null;
}) {
  const outcome = commands.outcome(`retry|${attemptId}`);
  const retried = outcome.status === 'success' ? (outcome.data as Attempt) : null;
  if (!retried) return null;
  return (
    <CommandSuccess
      tone="pending"
      label={`Retry ${DELIVERY_STATUS[retried.status].label.toLowerCase()}`}
    >
      <span className="caption">
        A new attempt was queued {formatInstant(retried.queuedAt, timezone)}; the failed one stays
        as recorded.
      </span>
    </CommandSuccess>
  );
}
