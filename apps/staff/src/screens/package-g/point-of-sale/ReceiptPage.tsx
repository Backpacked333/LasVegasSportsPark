/**
 * SCR-S-55 receipt (§3.16 POS "receipts", SPK-PAY-002): what the customer keeps, as the API
 * states it (`GET /v1/pos-sales/{id}/receipt`): lines with their approved taxes and fees, the
 * charges totalled by code, tenders and returns. An unpaid sale has no receipt: the page reads
 * the sale first (`GET /v1/pos-sales/{id}`, the same readers) and asks for the receipt only once
 * the API says it is paid, so a card still waiting for the processor reads "No receipt yet" rather
 * than a refusal (SPK-PAY-007); RECEIPT_NOT_AVAILABLE is still shown if it comes. A receipt the
 * viewer may not read is "not available" without implying it exists (§4.10). Times are in the
 * facility's zone.
 */
import { Link } from 'react-router';
import { useApiQuery } from '../../../api/useApiQuery';
import { CommandError, detailCode } from '../../../features/pos-access-accounting/CommandError';
import { useFacilityDirectory } from '../../../features/pos-access-accounting/facilities';
import { LinkNotAvailable, useRecordParam } from '../../../features/pos-access-accounting/fields';
import { POS_SALE_STATUS, POS_TENDER_KIND } from '../../../features/pos-access-accounting/labels';
import { formatInstant, formatMoney } from '../../../features/registration-finance/format';
import { Facts } from '../../../ui/FormFields';
import { QueryBoundary } from '../../../ui/QueryBoundary';
import { StatusBadge } from '../../../ui/StatusBadge';
import { POS_PATHS } from './paths';

export function ReceiptPage() {
  const saleId = useRecordParam('saleId');
  if (!saleId) return <LinkNotAvailable />;
  return <ReceiptView saleId={saleId} />;
}

/** The sale states that have a receipt (the API's PAID_SALE_STATES). */
const PAID_STATES: readonly string[] = ['paid', 'partially_returned', 'returned'];

function ReceiptView({ saleId }: { saleId: string }) {
  const directory = useFacilityDirectory();
  const sale = useApiQuery({ path: '/pos-sales/{id}', request: { path: { id: saleId } } });
  // A sale the viewer cannot read falls through to the receipt read, which answers for itself.
  const unpaid = sale.data !== undefined && !PAID_STATES.includes(sale.data.status);
  const receipt = useApiQuery({
    path: '/pos-sales/{id}/receipt',
    request: { path: { id: saleId } },
    enabled: (sale.data !== undefined || sale.error !== null) && !unpaid,
  });
  const back = <Link to={POS_PATHS.sale(saleId)}>Back to the sale</Link>;
  if (unpaid && sale.data) {
    const waiting = sale.data.tenders.some((t) => t.kind === 'card' && t.status === 'pending');
    return (
      <section aria-labelledby="pos-receipt-title">
        <h3 id="pos-receipt-title">Receipt {sale.data.saleNumber}</h3>
        <p role="status">
          <StatusBadge {...POS_SALE_STATUS[sale.data.status]} />{' '}
          {sale.data.status === 'voided'
            ? 'No receipt: the sale was voided.'
            : waiting
              ? 'No receipt yet: the card processor has not answered, so the sale is not paid.'
              : 'No receipt yet: the sale is not paid.'}
        </p>
        <p>{back}</p>
      </section>
    );
  }
  if (receipt.data === undefined && detailCode(receipt.error) === 'RECEIPT_NOT_AVAILABLE') {
    return (
      <section aria-labelledby="pos-receipt-title">
        <h3 id="pos-receipt-title">Receipt</h3>
        <CommandError error={receipt.error} />
        <p>{back}</p>
      </section>
    );
  }
  return (
    <section aria-labelledby="pos-receipt-title">
      <h3 id="pos-receipt-title">Receipt {receipt.data?.saleNumber ?? ''}</h3>
      <QueryBoundary query={receipt} label="the receipt" empty={{ title: '', description: '' }}>
        {(data) => {
          const zone = directory.timeZoneOf(data.facilityId);
          const c = data.currency;
          return (
            <article aria-label={`Receipt of sale ${data.saleNumber}`}>
              <p>
                <StatusBadge {...POS_SALE_STATUS[data.status]} />
              </p>
              <Facts
                label="Receipt"
                items={[
                  ['Sale number', data.saleNumber],
                  ['Facility', directory.nameOf(data.facilityId)],
                  ['Paid at', data.paidAt ? formatInstant(data.paidAt, zone) : 'Not paid'],
                ]}
              />
              <div className="rf-table-wrap">
                <table className="rf-table" aria-label="Receipt lines">
                  <thead>
                    <tr>
                      <th scope="col">Item</th>
                      <th scope="col">Quantity</th>
                      <th scope="col">Unit price</th>
                      <th scope="col">Taxes and fees</th>
                      <th scope="col">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.lines.map((line, i) => (
                      <tr key={`${line.name}-${i}`}>
                        <td>
                          {/* SPK-PAY-016 (proposed): an open amount reads by its description. */}
                          {line.description ? (
                            <>
                              {line.description}
                              <span className="caption"> {line.name}</span>
                            </>
                          ) : (
                            line.name
                          )}
                        </td>
                        <td>{line.quantity}</td>
                        <td>{formatMoney(line.unitPriceMinor, c)}</td>
                        <td>
                          {line.charges.length === 0
                            ? 'None'
                            : line.charges
                                .map((ch) => `${ch.label}: ${formatMoney(ch.amountMinor, c)}`)
                                .join(', ')}
                        </td>
                        <td>{formatMoney(line.lineTotalMinor, c)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Facts
                label="Receipt totals"
                items={[
                  ['Subtotal', formatMoney(data.subtotalMinor, c)],
                  ...data.charges.map(
                    (ch) =>
                      [`${ch.label} (${ch.code})`, formatMoney(ch.amountMinor, c)] as [
                        string,
                        string,
                      ],
                  ),
                  ['Total', formatMoney(data.totalMinor, c)],
                  ...data.tenders.map(
                    (t, i) =>
                      [
                        `Paid by ${POS_TENDER_KIND[t.kind]} (${i + 1})`,
                        formatMoney(t.amountMinor, c),
                      ] as [string, string],
                  ),
                  ...data.returns.map(
                    (r, i) =>
                      [
                        `Returned by ${POS_TENDER_KIND[r.tenderKind]} (${i + 1})`,
                        `${formatMoney(r.amountMinor, c)}, ${formatInstant(r.returnedAt, zone)}`,
                      ] as [string, string],
                  ),
                ]}
              />
            </article>
          );
        }}
      </QueryBoundary>
      <p>{back}</p>
    </section>
  );
}
