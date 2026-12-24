/**
 * SCR-S-38 Reconciliation (SPK-PAY-010, SPK-PAY-011, SPK-PAY-012, SPK-REPORT-002, §5.5): for a
 * period and currency (`GET /v1/finance/reconciliation-report`), orders, obligations, customer
 * receipts, refunds, credits, processor fees, disputes, settlements and cash each in their own
 * section, never netted; the operational subledger balances as posted (append-only, corrections
 * are reversing entries, nothing here edits a balance); payment volume is never shown as revenue.
 *
 * Command (idempotency key per intent): `POST /v1/settlement-reconciliations` records a processor
 * settlement, or counts the desk for whole facility days (`DeskCount.tsx`: cash, checks and card
 * terminal payments each on their own line, never netted, SPK-PAY-011). A mismatch is raised to
 * the finance operator queue. Money is taken on the balance itself (SCR-S-35, `TakePayment`), not
 * here. Accounting export is pending DEC-022. The days of the report and of a
 * settlement are days at the facility the viewer works in (SPK-SCHED-008), and the currency starts
 * as the organization's own (SPK-PAY-001), the desk's while none is set. Without one known time zone they are UTC days, and the
 * form says so. Unknown payment and refund outcomes open their
 * lists (`GET /v1/payments?status=unknown`, `GET /v1/refunds?status=unknown`, FIN-02); export
 * batches are SCR-S-57, used only when the `accounting` switch is on (DEC-016, DEC-081).
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { useHomeTimeZone } from '../../api/facility-directory';
import { useApiQuery } from '../../api/useApiQuery';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import { useCurrencyField } from '../../features/registration-finance/currency';
import { useFacilities, useInstant } from '../../features/registration-finance/facilities';
import { Facts, TextArea, TextField } from '../../features/registration-finance/fields';
import {
  formatMoney,
  localDay,
  localDayToInstant,
  parseMoneyInput,
} from '../../features/registration-finance/format';
import {
  LEDGER_ACCOUNT,
  SETTLEMENT_STATUS,
  TENDER_KIND,
} from '../../features/registration-finance/labels';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import { FINANCE_LINKS, SectionNav } from '../../features/registration-finance/SectionNav';
import { useNow } from '../../providers/AppProviders';
import {
  LockedNote,
  outcomePending,
  useSameRequest,
} from '../../features/registration-finance/sameRequest';
import { Button } from '../../ui/Button';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';

import { PageHeader } from '../../ui/Page';
import { CountedKinds, DESK_CURRENCY, DeskCount } from './DeskCount';
import { providerLabel } from '../../ui/codes';
type Report = Schema<'ReconciliationReport'>;

/** The zone whose days are counted here, and what a date field says about it. */
function useDayZone(): { zone: string; hint: string | undefined; ready: boolean } {
  const home = useHomeTimeZone();
  const { ready } = useFacilities();
  if (home) return { zone: home, hint: `A day at the facility (${home}).`, ready };
  const hint = ready ? 'A day in UTC: your facilities share no known time zone.' : undefined;
  return { zone: 'UTC', hint, ready };
}

/** True when the period has no movement in any category. */
export function reportIsEmpty(report: Report): boolean {
  return (
    report.orders.count === 0 &&
    report.obligations.openCount === 0 &&
    report.obligations.settledCount === 0 &&
    report.receipts.count === 0 &&
    report.refunds.succeededMinor === 0 &&
    report.refunds.reservedMinor === 0 &&
    report.refunds.unknownCount === 0 &&
    report.credits.issuedMinor === 0 &&
    report.credits.redeemedMinor === 0 &&
    report.credits.pendingApprovalMinor === 0 &&
    report.processorFeesMinor === 0 &&
    report.disputes.count === 0 &&
    report.disputes.openCount === 0 &&
    report.disputes.lostMinor === 0 &&
    report.disputes.feesMinor === 0 &&
    report.settlements.length === 0 &&
    report.cash.recordedMinor === 0
  );
}

function SettlementRow({ settlement }: { settlement: Schema<'SettlementReconciliation'> }) {
  const instant = useInstant();
  // A desk count covers whole days at its own facility (SPK-SCHED-008).
  const zone = useFacilities().timeZoneOf(settlement.facilityId);
  return (
    <li>
      <div className="row-text">
        <span className="row-title">
          {settlement.kind === 'processor_settlement'
            ? `Processor settlement${settlement.provider ? ` (${providerLabel(settlement.provider)})` : ''}`
            : 'Desk count'}
        </span>
        <span className="caption">
          {instant(settlement.periodStart, zone)} to {instant(settlement.periodEnd, zone)} ·
          expected {formatMoney(settlement.expectedMinor, settlement.currency)} ·{' '}
          {settlement.kind === 'cash_drawer' ? 'counted' : 'reported'}{' '}
          {formatMoney(settlement.reportedMinor, settlement.currency)} · difference{' '}
          {formatMoney(settlement.differenceMinor, settlement.currency)}
        </span>
        {settlement.kinds ? <CountedKinds count={settlement} /> : null}
        {settlement.acceptedReason ? (
          <span className="caption">Difference accepted: {settlement.acceptedReason}</span>
        ) : null}
      </div>
      {settlement.supersededById ? (
        <StatusBadge tone="neutral" label="Counted again" />
      ) : (
        <StatusBadge {...SETTLEMENT_STATUS[settlement.status]} />
      )}
    </li>
  );
}

function ReportView({ report }: { report: Report }) {
  const c = report.currency;
  const instant = useInstant();
  return (
    <>
      <p className="caption">
        Each category is reported on its own and never netted. Payment volume is not revenue:
        revenue appears only as posted to the subledger.
      </p>
      <div className="rf-grid">
        <section className="rf-panel" aria-label="Orders">
          <h3>Orders</h3>
          <Facts
            label="Orders figures"
            items={[
              ['Orders', String(report.orders.count)],
              ['Order total', formatMoney(report.orders.totalMinor, c)],
              ['Paid orders', String(report.orders.paidCount)],
            ]}
          />
        </section>
        <section className="rf-panel" aria-label="Obligations">
          <h3>Obligations</h3>
          <Facts
            label="Obligations figures"
            items={[
              ['Open', String(report.obligations.openCount)],
              ['Open remaining', formatMoney(report.obligations.openRemainingMinor, c)],
              ['Settled', String(report.obligations.settledCount)],
            ]}
          />
        </section>
        <section className="rf-panel" aria-label="Customer receipts">
          <h3>Customer receipts</h3>
          <Facts
            label="Receipts figures"
            items={[
              ['Through the processor', formatMoney(report.receipts.processorMinor, c)],
              ['At the desk', formatMoney(report.receipts.cashMinor, c)],
              ['Receipts', String(report.receipts.count)],
              ['Excess held', formatMoney(report.receipts.excessMinor, c)],
            ]}
          />
        </section>
        <section className="rf-panel" aria-label="Refunds">
          <h3>Refunds</h3>
          <Facts
            label="Refunds figures"
            items={[
              ['Succeeded', formatMoney(report.refunds.succeededMinor, c)],
              ['Reserved, pending', formatMoney(report.refunds.reservedMinor, c)],
              ['Unknown outcomes', String(report.refunds.unknownCount)],
            ]}
          />
          {report.refunds.unknownCount > 0 ? (
            <Link to="/finance/credits">Open the refunds with an unknown result</Link>
          ) : null}
        </section>
        <section className="rf-panel" aria-label="Credits">
          <h3>Credits</h3>
          <Facts
            label="Credits figures"
            items={[
              ['Issued', formatMoney(report.credits.issuedMinor, c)],
              ['Redeemed', formatMoney(report.credits.redeemedMinor, c)],
              ['Pending approval', formatMoney(report.credits.pendingApprovalMinor, c)],
            ]}
          />
        </section>
        <section className="rf-panel" aria-label="Processor fees">
          <h3>Processor fees</h3>
          <p>{formatMoney(report.processorFeesMinor, c)}</p>
        </section>
        <section className="rf-panel" aria-label="Disputes">
          <h3>Disputes</h3>
          <Facts
            label="Disputes figures"
            items={[
              ['Opened in the period', String(report.disputes.count)],
              ['Not decided yet', String(report.disputes.openCount)],
              ['Held by banks now', formatMoney(report.disputes.withheldMinor, c)],
              ['Lost', formatMoney(report.disputes.lostMinor, c)],
              ['Dispute fees', formatMoney(report.disputes.feesMinor, c)],
              ...(report.disputes.nextReplyBy
                ? ([['Next answer due', instant(report.disputes.nextReplyBy)]] as [
                    string,
                    string,
                  ][])
                : []),
            ]}
          />
          <p className="caption">Dispute fees are part of the processor fees.</p>
          {report.disputes.openCount > 0 ? (
            <Link to="/finance/payments?view=disputes">Open the card disputes</Link>
          ) : null}
        </section>
        <section className="rf-panel" aria-label="Taken at the desk">
          <h3>Taken at the desk</h3>
          <Facts
            label="Desk figures"
            items={[
              ['Taken', formatMoney(report.cash.recordedMinor, c)],
              ['Taken back or handed back', formatMoney(report.cash.takenBackMinor ?? 0, c)],
              ['Not counted yet', formatMoney(report.cash.unreconciledMinor, c)],
            ]}
          />
          {(report.cash.kinds ?? []).length > 0 ? (
            <ul className="list" aria-label="Desk payments by payment method">
              {(report.cash.kinds ?? []).map((k) => (
                <li key={k.tenderKind}>
                  <span>{TENDER_KIND[k.tenderKind]}</span>
                  <span className="caption">
                    taken {formatMoney(k.recordedMinor, c)} · back{' '}
                    {formatMoney(k.takenBackMinor, c)} · not counted{' '}
                    {formatMoney(k.unreconciledMinor, c)}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </section>
      </div>
      <section className="rf-panel" aria-labelledby="settlements-title">
        <h3 id="settlements-title">Settlements</h3>
        {report.settlements.length === 0 ? (
          <p>No settlement or desk count was recorded in this period.</p>
        ) : (
          <ul className="list" aria-label="Settlements">
            {report.settlements.map((s) => (
              <SettlementRow key={s.id} settlement={s} />
            ))}
          </ul>
        )}
      </section>
      {report.exceptions.unknownPayments > 0 || report.exceptions.recoveryRequiredCheckouts > 0 ? (
        <section className="rf-panel" aria-labelledby="recon-exceptions-title">
          <h3 id="recon-exceptions-title">Recovery required</h3>
          <p>
            {report.exceptions.unknownPayments} unknown payment outcome(s) and{' '}
            {report.exceptions.recoveryRequiredCheckouts} checkout(s) needing recovery. Owner:
            finance operator queue.{' '}
            <Link to="/finance/payments?view=attempts">Open the payment attempts</Link> or{' '}
            <Link to="/finance/payments">the finance exceptions</Link>.
          </p>
        </section>
      ) : null}
      <section className="rf-panel" aria-labelledby="ledger-title">
        <h3 id="ledger-title">Subledger balances</h3>
        <p className="caption">
          Append-only: corrections are reversing or adjusting entries, and balances cannot be edited
          here.
        </p>
        <div className="rf-table-wrap">
          <table className="rf-table" aria-label="Subledger balances">
            <thead>
              <tr>
                <th scope="col">Account</th>
                <th scope="col">Debits</th>
                <th scope="col">Credits</th>
                <th scope="col">Balance (debit positive)</th>
              </tr>
            </thead>
            <tbody>
              {report.ledger.map((row) => (
                <tr key={row.accountCode}>
                  <td>{LEDGER_ACCOUNT[row.accountCode]}</td>
                  <td>{formatMoney(row.debitMinor, c)}</td>
                  <td>{formatMoney(row.creditMinor, c)}</td>
                  <td>{formatMoney(row.balanceMinor, c)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}

function RecordSettlement() {
  const online = useOnline();
  const { zone, hint } = useDayZone();
  const [provider, setProvider] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [currency, setCurrency] = useCurrencyField(null, DESK_CURRENCY);
  const [reported, setReported] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [local, setLocal] = useState<Record<string, string>>({});
  const record = useApiCommand('post', '/settlement-reconciliations', {
    invalidate: [
      ['api', '/finance/reconciliation-report'],
      ['api', '/exceptions'],
    ],
  });
  const server = fieldErrorsOf(record.error);
  const same = useSameRequest(record.submit);
  const locked = outcomePending(record.error);
  return (
    <details className="rf-panel">
      <summary>Record a card processor settlement</summary>
      <form
        noValidate
        aria-label="Record a card processor settlement"
        onSubmit={(event) => {
          event.preventDefault();
          const errors: Record<string, string> = {};
          const code = currency.trim().toUpperCase();
          if (!provider.trim()) errors.provider = 'Name the processor.';
          const periodStart = localDayToInstant(from, zone);
          const periodEnd = localDayToInstant(to, zone, true);
          if (!periodStart) errors.periodStart = 'Enter the first day.';
          if (!periodEnd) errors.periodEnd = 'Enter the last day.';
          if (periodStart && periodEnd && periodStart >= periodEnd)
            errors.periodEnd = 'The period must end after it starts.';
          if (!/^[A-Z]{3}$/.test(code)) errors.currency = 'Enter a three-letter currency code.';
          const reportedMinor = /^[A-Z]{3}$/.test(code)
            ? parseMoneyInput(reported, code, true)
            : null;
          if (reportedMinor === null) errors.reportedMinor = 'Enter the reported total.';
          setLocal(errors);
          if (
            !periodStart ||
            !periodEnd ||
            reportedMinor === null ||
            Object.keys(errors).length > 0
          )
            return;
          same
            .send({
              body: {
                kind: 'processor_settlement',
                periodStart,
                periodEnd,
                currency: code,
                reportedMinor,
                provider: provider.trim(),
                ...(reference.trim() ? { externalReference: reference.trim() } : {}),
                ...(notes.trim() ? { notes: notes.trim() } : {}),
              },
            })
            .then(() => setReported(''))
            .catch(() => undefined);
        }}
      >
        <fieldset className="rf-plain" disabled={locked}>
          <div className="rf-grid">
            <TextField
              label="Processor"
              required
              value={provider}
              onChange={setProvider}
              error={local.provider ?? server.provider}
            />
            <TextField
              label="First day"
              type="date"
              required
              hint={hint}
              value={from}
              onChange={setFrom}
              error={local.periodStart ?? server.periodStart}
            />
            <TextField
              label="Last day"
              type="date"
              required
              hint="The same day for one day."
              value={to}
              onChange={setTo}
              error={local.periodEnd ?? server.periodEnd}
            />
            <TextField
              label="Settlement currency"
              required
              value={currency}
              onChange={setCurrency}
              error={local.currency ?? server.currency}
            />
            <TextField
              label="Reported total"
              inputMode="decimal"
              required
              value={reported}
              onChange={setReported}
              error={local.reportedMinor ?? server.reportedMinor}
            />
            <TextField label="External reference" value={reference} onChange={setReference} />
          </div>
          <TextArea label="Settlement notes" value={notes} onChange={setNotes} />
          <div className="rf-actions">
            <Button type="submit" busy={record.isProcessing} disabled={!online || locked}>
              Reconcile
            </Button>
          </div>
        </fieldset>
        <OfflineCaption action="recording a reconciliation" />
        {record.isProcessing ? <p role="status">Matching against the ledger…</p> : null}
        {record.data ? (
          <div role="status">
            <StatusBadge {...SETTLEMENT_STATUS[record.data.status]} /> Expected{' '}
            {formatMoney(record.data.expectedMinor, record.data.currency)}, reported{' '}
            {formatMoney(record.data.reportedMinor, record.data.currency)}, difference{' '}
            {formatMoney(record.data.differenceMinor, record.data.currency)}.
            {record.data.status === 'discrepancy'
              ? ' The discrepancy is in the finance operator queue; it is never netted against other differences.'
              : ''}
          </div>
        ) : null}
        <LockedNote
          error={record.error}
          reread={record.reread}
          onNewRequest={() => {
            record.reset();
            same.forget();
          }}
        />
        <CommandError error={record.error} onRetry={same.retry} />
      </form>
    </details>
  );
}

export function ReconciliationScreen() {
  const { zone, hint, ready } = useDayZone();
  const today = localDay(useNow(), zone);
  const [chosenFrom, setFrom] = useState<string | null>(null);
  const [chosenTo, setTo] = useState<string | null>(null);
  const from = chosenFrom ?? `${today.slice(0, 8)}01`;
  const to = chosenTo ?? today;
  const [currency, setCurrency] = useCurrencyField(null, DESK_CURRENCY);
  const code = currency.trim().toUpperCase();
  const fromInstant = localDayToInstant(from, zone);
  const toInstant = localDayToInstant(to, zone, true);
  const valid =
    fromInstant !== null &&
    toInstant !== null &&
    fromInstant < toInstant &&
    /^[A-Z]{3}$/.test(code);
  const report = useApiQuery({
    path: '/finance/reconciliation-report',
    request: { query: { from: fromInstant ?? '', to: toInstant ?? '', currency: code } },
    enabled: valid && ready,
  });
  return (
    <section aria-labelledby="reconciliation-title">
      <PageHeader
        eyebrow="Business · Finance"
        title="Reconciliation"
        titleId="reconciliation-title"
      />
      <SectionNav label="Finance" links={FINANCE_LINKS} />
      <div className="rf-grid">
        <TextField label="From" type="date" hint={hint} value={from} onChange={setFrom} />
        <TextField
          label="To"
          type="date"
          hint="This day is included."
          value={to}
          onChange={setTo}
        />
        <TextField
          label="Report currency"
          hint="Three letters; amounts in other currencies are reported separately."
          value={currency}
          onChange={setCurrency}
        />
      </div>
      {valid ? (
        <QueryBoundary
          query={report}
          label="the reconciliation report"
          isEmpty={reportIsEmpty}
          empty={{
            title: 'No movements',
            description:
              'The period has no orders, receipts, refunds, credits, settlements or cash in this currency.',
          }}
          unavailableOffline={['recording settlements and desk counts']}
        >
          {(data) => <ReportView report={data} />}
        </QueryBoundary>
      ) : (
        <p>
          Enter a period whose last day is not before its first, and a currency, to see the report.
        </p>
      )}
      <DeskCount />
      <RecordSettlement />
      <p className="caption">
        For your books, copy the figures from this report. Export batches for an accounting system
        are under Accounting export batches, once that is turned on.
      </p>
    </section>
  );
}
