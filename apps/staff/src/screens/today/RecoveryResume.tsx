/**
 * The way out of recovery mode on SCR-S-02 (§5.8, SPK-AT-028, SPK-UX-006; docs/runbooks/recovery.md
 * section 5.4). After a restore each organization has one `reliability.recovery_mode` exception:
 * money commands are refused and no message is sent until the general manager resumes with a
 * reason. "Mark resolved" is refused for it, so this panel is the only way on the site.
 *
 * `GET /v1/recovery` says what still has to be settled; each item links to the screen that settles
 * it. `POST /v1/recovery/resume` is refused while one is left, and the API decides that, not this
 * panel. Offline the command is not sent.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, CommandSuccess } from '../../ui/CommandFeedback';
import { TextAreaField } from '../../ui/FormFields';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { EXCEPTIONS_KEY, EXCEPTION_KEY, TODAY_KEY } from './TodayScreen';

type OperationalException = Schema<'OperationalException'>;
type RecoveryBlocker = Schema<'RecoveryBlocker'>;

export const RECOVERY_MODE = 'reliability.recovery_mode';
export const RESUME_ACTION = 'operations.resume_after_recovery';
const RECOVERY_KEY = ['api', '/recovery'] as const;

/** What each blocker asks for in words, and the screen where it is done. */
const BLOCKERS: Readonly<
  Record<string, { text: string; named?: (processor: string) => string; to: string; link: string }>
> = {
  payment_outcomes_unresolved: {
    text: 'Payments whose outcome is not known yet.',
    to: '/finance/payments?view=attempts',
    link: 'Open payments',
  },
  refund_outcomes_unresolved: {
    text: 'Refunds whose outcome is not known yet.',
    to: '/finance',
    link: 'Open finance',
  },
  processor_settlement_missing: {
    text: 'Record the card processor’s total since the restore. Without online payments: processor "none", total 0.',
    named: (processor) =>
      `Record the card processor’s total since the restore, with the processor "${processor}". Nothing since then: total 0.`,
    to: '/finance/reconciliation',
    link: 'Open reconciliation',
  },
  processor_settlement_discrepancy: {
    text: 'The card processor’s total differs from what is recorded here. Settle the difference, then record it again.',
    named: (processor) =>
      `The total of the card processor "${processor}" differs from what is recorded here. Settle the difference, then record it again.`,
    to: '/finance/reconciliation',
    link: 'Open reconciliation',
  },
};

function Blocker({ blocker }: { blocker: RecoveryBlocker }) {
  const known = BLOCKERS[blocker.code];
  const named = blocker.processor ? known?.named?.(blocker.processor) : undefined;
  return (
    <li>
      {named ?? known?.text ?? blocker.message}
      {blocker.count === undefined ? null : ` (${blocker.count})`}{' '}
      {known ? <Link to={known.to}>{known.link}</Link> : null}
    </li>
  );
}

export function RecoveryResume({ exception }: { exception: OperationalException }) {
  const waiting =
    exception.category === RECOVERY_MODE &&
    exception.status !== 'resolved' &&
    exception.status !== 'closed';
  const permissions = usePermissions();
  const { online } = useApp();
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const recovery = useApiQuery({ path: '/recovery', enabled: waiting });
  const resume = useApiCommand('post', '/recovery/resume', {
    invalidate: [RECOVERY_KEY, EXCEPTION_KEY, EXCEPTIONS_KEY, TODAY_KEY],
  });
  if (done) return <CommandSuccess message="Normal operation has resumed. Payments work again." />;
  if (!waiting) return null;
  const mayResume = permissions.isPermitted(RESUME_ACTION) === true;

  /** A refusal means that something is left after all: read what, instead of offering it again. */
  const settle = (sent: Promise<unknown>) =>
    void sent.then(() => setDone(true)).catch(() => recovery.refetch());
  const send = () => {
    const trimmed = reason.trim();
    if (!trimmed) {
      setReasonError('Say what was compared and by whom; the reason is kept in the audit record.');
      return;
    }
    setReasonError(null);
    settle(resume.submit({ body: { reason: trimmed } }));
  };

  return (
    <section className="panel" aria-labelledby="recovery-title">
      <h3 id="recovery-title">Resume normal operation</h3>
      <p>
        The database was restored from a copy. Until someone resumes, no payment can be taken or
        refunded and no message is sent. First compare what happened after the copy was made: the
        paper lists, the card terminal and the bank.
      </p>
      <QueryBoundary
        query={recovery}
        label="what is left to settle"
        empty={{ title: '', description: '' }}
      >
        {(status) =>
          status.blockers.length > 0 ? (
            <>
              <p>Still to settle:</p>
              <ul className="list" aria-label="Still to settle">
                {status.blockers.map((b) => (
                  <Blocker key={`${b.code} ${b.processor ?? ''}`} blocker={b} />
                ))}
              </ul>
            </>
          ) : mayResume ? (
            <>
              <TextAreaField
                label="Reason to resume"
                hint="Say what was compared and by whom; it is kept in the audit record."
                value={reason}
                onChange={setReason}
                error={reasonError}
                maxLength={2000}
              />
              <div className="actions-row">
                <Button
                  busy={resume.isProcessing}
                  disabled={!online || resume.isProcessing}
                  onClick={send}
                >
                  Resume normal operation
                </Button>
              </div>
            </>
          ) : (
            <p>Everything is settled. The general manager can resume now.</p>
          )
        }
      </QueryBoundary>
      <CommandError error={resume.error} onRetry={() => settle(resume.resend())} />
    </section>
  );
}
