/**
 * SCR-S-37 Refunds and credits: credits (SPK-PAY-009, SPK-PAY-008, DEC-009, DEC-058). Each credit
 * shows its owner, currency, permitted uses, expiry, original and remaining balance, source,
 * status and redemption history (redemptions and reversals). Finance may approve a credit held
 * pending approval (an overpayment, POL-015), redeem one against an obligation (the API prevents
 * redeeming the same credit twice), and issue a goodwill or adjustment credit with a reason.
 * Every command carries an idempotency key per intent. Expiry and permitted uses are what finance
 * enters: the policy is pending DEC-058, so nothing is preset.
 *
 * Credits are listed per owner (`GET /v1/credits?ownerPersonId=`, keyset pages with "Load more");
 * `/finance/credits/{id}` opens one credit. Refunds are listed by state (`GET /v1/refunds?status=`,
 * FIN-02; `unknown` first, as it holds reserved funds) and requested from a succeeded payment
 * attempt (see the payment screen).
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiPages } from '../../api/useApiPages';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import {
  CheckboxGroup,
  Facts,
  SelectField,
  TextArea,
  TextField,
} from '../../features/registration-finance/fields';
import { PersonReferenceField } from '../../features/registration-finance/PersonSearch';
import {
  dateToInstant,
  formatMoney,
  humanize,
  parseMoneyInput,
} from '../../features/registration-finance/format';
import { CREDIT_STATUS, REFUND_STATUS } from '../../features/registration-finance/labels';
import { PersonName } from '../../features/registration-finance/names';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import { PENDING } from '../../features/registration-finance/pending';
import { RefundList } from '../../features/registration-finance/RefundList';
import {
  LockedNote,
  outcomePending,
  useSameRequest,
} from '../../features/registration-finance/sameRequest';
import { FINANCE_LINKS, SectionNav } from '../../features/registration-finance/SectionNav';
import { Button } from '../../ui/Button';
import { LoadMore } from '../../ui/LoadMore';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';

import { PageHeader } from '../../ui/Page';
import { withoutCodes } from '../../ui/codes';
import { useInstant } from '../../features/registration-finance/facilities';
type Credit = Schema<'Credit'>;
type CreditUse = Schema<'CreditUse'>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CREDIT_INVALIDATE = [
  ['api', '/credits'],
  ['api', '/credits/{id}'],
] as const;
const USES: readonly { value: CreditUse; label: string }[] = [
  { value: 'registration', label: 'Registration' },
  { value: 'obligation', label: 'Obligations' },
];

function CreditActions({ credit }: { credit: Credit }) {
  const online = useOnline();
  const queryClient = useQueryClient();
  const approve = useApiCommand('post', '/credits/{id}/approve', { invalidate: CREDIT_INVALIDATE });
  const redeem = useApiCommand('post', '/credits/{id}/redeem', { invalidate: CREDIT_INVALIDATE });
  const [obligationId, setObligationId] = useState('');
  const [amount, setAmount] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  // The obligation is chosen from the owner's open ones by what it is for, never typed as a
  // reference (walkthrough wording); its id is what the command carries.
  const redeemable = credit.status === 'active' && credit.permittedUses.includes('obligation');
  const openObligations = useApiQuery({
    path: '/obligations',
    request: { query: { debtorPersonId: credit.ownerPersonId, status: 'open', limit: 50 } },
    enabled: redeemable,
  });
  const obligationOptions = (openObligations.data?.items ?? [])
    .filter((o) => o.totals.currency === credit.currency && o.totals.remainingMinor > 0)
    .map((o) => ({
      value: o.id,
      label: `${o.description} · ${formatMoney(o.totals.remainingMinor, o.totals.currency)} left to pay`,
    }));
  const sameApprove = useSameRequest(approve.submit);
  const sameRedeem = useSameRequest(redeem.submit);
  const failed = approve.error ? 'approve' : redeem.error ? 'redeem' : null;
  const redeemLocked = outcomePending(redeem.error);
  const reload = () => {
    approve.reset();
    redeem.reset();
    sameApprove.forget();
    sameRedeem.forget();
    void queryClient.invalidateQueries({ queryKey: ['api', '/credits'] });
    void queryClient.invalidateQueries({ queryKey: ['api', '/credits/{id}'] });
  };
  return (
    <>
      {credit.status === 'pending_approval' ? (
        <div className="rf-actions">
          <Button
            busy={approve.isProcessing}
            disabled={!online}
            aria-label={`Approve the credit of ${formatMoney(credit.originalMinor, credit.currency)}`}
            onClick={() =>
              sameApprove
                .send({ path: { id: credit.id }, body: { expectedRevision: credit.revision } })
                .catch(() => undefined)
            }
          >
            Approve
          </Button>
        </div>
      ) : null}
      {redeemable ? (
        <form
          noValidate
          aria-label="Redeem against an obligation"
          onSubmit={(event) => {
            event.preventDefault();
            const errors: Record<string, string> = {};
            if (!UUID.test(obligationId.trim()))
              errors.obligationId = 'Choose what to pay with this credit.';
            const minor = parseMoneyInput(amount, credit.currency);
            if (minor === null)
              errors.amountMinor = `Enter a positive amount in ${credit.currency}.`;
            setLocal(errors);
            if (minor === null || Object.keys(errors).length > 0) return;
            sameRedeem
              .send({
                path: { id: credit.id },
                body: {
                  obligationId: obligationId.trim(),
                  amountMinor: minor,
                  expectedRevision: credit.revision,
                },
              })
              .catch(() => undefined);
          }}
        >
          <fieldset className="rf-plain" disabled={redeemLocked}>
            <div className="rf-grid">
              <SelectField
                label="Pay toward"
                value={obligationId}
                placeholder={
                  openObligations.isLoading
                    ? 'Loading what they owe…'
                    : obligationOptions.length === 0
                      ? 'Nothing open to pay in this currency'
                      : 'Choose a balance'
                }
                onChange={setObligationId}
                options={obligationOptions}
                hint="The credit owner’s open balances in the credit’s currency."
                error={local.obligationId}
              />
              <TextField
                label={`Amount to redeem (${credit.currency})`}
                inputMode="decimal"
                value={amount}
                onChange={setAmount}
                error={local.amountMinor}
              />
            </div>
            <Button
              type="submit"
              variant="secondary"
              busy={redeem.isProcessing}
              disabled={!online || redeemLocked}
            >
              Redeem
            </Button>
          </fieldset>
        </form>
      ) : null}
      <LockedNote error={redeem.error} reread={redeem.reread} onNewRequest={reload} />
      <CommandError
        error={approve.error ?? redeem.error}
        onReload={reload}
        onRetry={
          failed === 'approve'
            ? sameApprove.retry
            : failed === 'redeem'
              ? sameRedeem.retry
              : undefined
        }
        currency={credit.currency}
      />
    </>
  );
}

function CreditCard({ credit }: { credit: Credit }) {
  const instant = useInstant();
  return (
    <li aria-labelledby={`credit-${credit.id}`}>
      <div className="row-text">
        <span className="row-title" id={`credit-${credit.id}`}>
          <Link to={`/finance/credits/${credit.id}`}>
            Credit {formatMoney(credit.remainingMinor, credit.currency)} remaining of{' '}
            {formatMoney(credit.originalMinor, credit.currency)}
          </Link>
        </span>
        <StatusBadge {...CREDIT_STATUS[credit.status]} />
        <Facts
          label="Credit"
          items={[
            ['Owner', <PersonName key="owner" id={credit.ownerPersonId} fallback="Owner" />],
            ['Currency', credit.currency],
            ['Permitted uses', credit.permittedUses.map(humanize).join(', ')],
            // Credit expiry rules are pending (SPK-PAY-009): no expiry date makes no policy claim.
            [
              'Expiry',
              credit.expiresAt ? instant(credit.expiresAt) : 'No date set (expiry rules pending)',
            ],
            ['Source', humanize(credit.sourceKind)],
            ['Reason', withoutCodes(credit.reason)],
            ['Approved', instant(credit.approvedAt)],
          ]}
        />
        {credit.redemptions.length > 0 ? (
          <ul aria-label="Redemption history">
            {credit.redemptions.map((r) => (
              <li key={r.id}>
                {r.kind === 'redeem' ? 'Redeemed' : 'Reversal'}{' '}
                {formatMoney(r.amountMinor, credit.currency)} on {instant(r.redeemedAt)} (
                {humanize(r.referenceType)})
              </li>
            ))}
          </ul>
        ) : (
          <span className="caption">No redemptions.</span>
        )}
        <CreditActions credit={credit} />
      </div>
    </li>
  );
}

function IssueCredit({ ownerId }: { ownerId: string }) {
  const online = useOnline();
  const [owner, setOwner] = useState(ownerId);
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('');
  const [uses, setUses] = useState<string[]>([]);
  const [expires, setExpires] = useState('');
  const [sourceKind, setSourceKind] = useState<'goodwill' | 'adjustment' | ''>('');
  const [reason, setReason] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const issue = useApiCommand('post', '/credits', { invalidate: CREDIT_INVALIDATE });
  const server = fieldErrorsOf(issue.error);
  const same = useSameRequest(issue.submit);
  const locked = outcomePending(issue.error);
  return (
    <details className="rf-panel">
      <summary>Issue a credit</summary>
      <p className="caption">
        Credit expiry and permitted uses are pending a decision (owner:{' '}
        {PENDING.refundsCreditsCash.owner}); enter what finance approved.
      </p>
      <form
        noValidate
        aria-label="Issue a credit"
        onSubmit={(event) => {
          event.preventDefault();
          const errors: Record<string, string> = {};
          const code = currency.trim().toUpperCase();
          if (!UUID.test(owner.trim())) errors.ownerPersonId = 'Choose who the credit is for.';
          if (!/^[A-Z]{3}$/.test(code)) errors.currency = 'Enter a three-letter currency code.';
          const minor = /^[A-Z]{3}$/.test(code) ? parseMoneyInput(amount, code) : null;
          if (minor === null) errors.amountMinor = 'Enter a positive amount.';
          if (uses.length === 0) errors.permittedUses = 'Choose at least one permitted use.';
          if (!sourceKind) errors.sourceKind = 'Choose the source.';
          const expiresAt = expires ? dateToInstant(expires, true) : null;
          if (expires && !expiresAt) errors.expiresAt = 'Enter a date or leave empty.';
          if (!reason.trim()) errors.reason = 'A reason is required and is audited.';
          setLocal(errors);
          if (minor === null || !sourceKind || Object.keys(errors).length > 0) return;
          same
            .send({
              body: {
                ownerPersonId: owner.trim(),
                amountMinor: minor,
                currency: code,
                permittedUses: uses as CreditUse[],
                sourceKind,
                reason: reason.trim(),
                ...(expiresAt ? { expiresAt } : {}),
              },
            })
            .then(() => setAmount(''))
            .catch(() => undefined);
        }}
      >
        <fieldset className="rf-plain" disabled={locked}>
          <div className="rf-grid">
            <PersonReferenceField
              label="Credit for"
              person="Credit holder"
              hint="Find them by name below, or paste a reference copied from another screen."
              required
              value={owner}
              onChange={setOwner}
              error={local.ownerPersonId ?? server.ownerPersonId}
            />
            <TextField
              label="Credit amount"
              inputMode="decimal"
              required
              value={amount}
              onChange={setAmount}
              error={local.amountMinor ?? server.amountMinor}
            />
            <TextField
              label="Credit currency"
              required
              value={currency}
              onChange={setCurrency}
              error={local.currency ?? server.currency}
            />
            <TextField
              label="Expires at the end of (UTC date)"
              type="date"
              hint="Leave empty for no expiry."
              value={expires}
              onChange={setExpires}
              error={local.expiresAt ?? server.expiresAt}
            />
            <SelectField
              label="Source"
              required
              value={sourceKind}
              placeholder="Choose a source"
              onChange={(v) => setSourceKind(v as 'goodwill' | 'adjustment' | '')}
              options={[
                { value: 'goodwill', label: 'Goodwill' },
                { value: 'adjustment', label: 'Adjustment' },
              ]}
              error={local.sourceKind}
            />
          </div>
          <CheckboxGroup legend="Permitted uses" options={USES} values={uses} onChange={setUses} />
          {local.permittedUses ? <p className="rf-error">{local.permittedUses}</p> : null}
          <TextArea
            label="Reason for the credit"
            required
            value={reason}
            onChange={setReason}
            error={local.reason ?? server.reason}
          />
          <div className="rf-actions">
            <Button type="submit" busy={issue.isProcessing} disabled={!online || locked}>
              Issue the credit
            </Button>
          </div>
        </fieldset>
        <OfflineCaption action="issuing a credit" />
        {issue.data ? (
          <p role="status">
            Credit issued: {formatMoney(issue.data.originalMinor, issue.data.currency)},{' '}
            {CREDIT_STATUS[issue.data.status].label}.
          </p>
        ) : null}
        <LockedNote
          error={issue.error}
          reread={issue.reread}
          onNewRequest={() => {
            issue.reset();
            same.forget();
          }}
        />
        <CommandError error={issue.error} onRetry={same.retry} />
      </form>
    </details>
  );
}

function OwnerCredits({ ownerId }: { ownerId: string }) {
  const credits = useApiPages({
    path: '/credits',
    request: { query: { ownerPersonId: ownerId, limit: 50 } },
  });
  return (
    <>
      <QueryBoundary
        query={credits}
        label="credits"
        isEmpty={(items) => items.length === 0}
        empty={{ title: 'No credits', description: 'This person holds no credits.' }}
        unavailableOffline={['approving or redeeming credits']}
      >
        {(items) => (
          <ul className="list" aria-label="Credits">
            {items.map((credit) => (
              <CreditCard key={credit.id} credit={credit} />
            ))}
          </ul>
        )}
      </QueryBoundary>
      <LoadMore pages={credits} label="credits" />
    </>
  );
}

type RefundStatus = Schema<'RefundStatus'>;

/** SPK-PAY-008: refunds by state (FIN-02); `unknown` first, since it holds reserved funds. */
function RefundsByState() {
  const [status, setStatus] = useState<RefundStatus | ''>('unknown');
  return (
    <section className="rf-panel" aria-labelledby="refunds-by-state-title">
      <h3 id="refunds-by-state-title">Refunds</h3>
      <p className="caption">
        Refunds start from a succeeded payment attempt: open it from{' '}
        <Link to="/finance/payments?view=attempts">Payment attempts</Link>.
      </p>
      <SelectField
        label="Refund state"
        value={status}
        placeholder="Every state"
        onChange={(v) => setStatus(v as RefundStatus | '')}
        options={Object.entries(REFUND_STATUS).map(([value, badge]) => ({
          value,
          label: badge.label,
        }))}
      />
      <RefundList
        filter={status ? { status } : {}}
        label="Refunds by state"
        emptyDescription={
          status === 'unknown' ? 'No refund has an unknown result.' : 'No refund matches.'
        }
      />
    </section>
  );
}

function OneCredit({ creditId }: { creditId: string }) {
  const credit = useApiQuery({ path: '/credits/{id}', request: { path: { id: creditId } } });
  return (
    <QueryBoundary
      query={credit}
      label="the credit"
      empty={{ title: '', description: '' }}
      unavailableOffline={['approving or redeeming']}
    >
      {(data) => (
        <ul className="list" aria-label="Credits">
          <CreditCard credit={data} />
        </ul>
      )}
    </QueryBoundary>
  );
}

export function CreditsScreen() {
  const { creditId } = useParams();
  const [owner, setOwner] = useState('');
  const ownerId = UUID.test(owner.trim()) ? owner.trim() : '';
  return (
    <section aria-labelledby="credits-title">
      <PageHeader
        eyebrow="Business · Finance"
        title="Refunds and credits"
        titleId="credits-title"
      />
      <SectionNav label="Finance" links={FINANCE_LINKS} />
      {creditId ? null : <RefundsByState />}
      <h3>Credits</h3>
      {creditId ? (
        <OneCredit creditId={creditId} />
      ) : (
        <>
          <PersonReferenceField
            label="Whose credits"
            person="Credit owner"
            hint="Find them by name below, or paste a reference copied from another screen."
            value={owner}
            onChange={setOwner}
          />
          {ownerId ? (
            <OwnerCredits ownerId={ownerId} />
          ) : (
            <StateView
              variant="empty"
              title="Choose a credit owner"
              description="Find the person by name to list their credits with balances and history."
            />
          )}
          <IssueCredit ownerId={ownerId} />
        </>
      )}
    </section>
  );
}
