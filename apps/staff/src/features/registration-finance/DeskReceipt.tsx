/**
 * The receipt of one payment taken at the desk (SPK-PAY-012, SPK-PAY-002): what was paid, how, the
 * slip or check number, when and where, exactly as recorded. It can be printed for the family; the
 * family also finds it under their receipts in the app. No card number is ever part of it.
 */
import type { Schema } from '@sportspark/api-client';
import { Button } from '../../ui/Button';
import { useInstant, useFacilities } from './facilities';
import { formatMoney } from './format';
import { CASH_REFERENCE } from './TenderFields';
import { TENDER_KIND } from './labels';
import { PersonName } from './names';

type CashTender = Schema<'CashTender'>;

/** The slip or check number as typed; nothing for cash without a paper receipt. */
export function tenderNumber(evidence: CashTender['evidence']): string | null {
  const reference = evidence.reference;
  return typeof reference === 'string' && reference !== CASH_REFERENCE ? reference : null;
}

export function DeskReceipt({
  tenders,
  description,
}: {
  /** One payment, or the several a sale took at once. */
  tenders: readonly CashTender[];
  /** What was paid, in the family's words, for each payment (or the one for all). */
  description: string | readonly string[];
}) {
  const instant = useInstant();
  const { facilities } = useFacilities();
  const first = tenders[0];
  if (!first) return null;
  const total = tenders.reduce((sum, t) => sum + t.amountMinor, 0);
  const number = tenderNumber(first.evidence);
  const place = facilities.find((f) => f.id === first.facilityId)?.name;
  return (
    <div>
      <section className="desk-receipt" aria-label="Receipt">
        {place ? <p className="desk-receipt-place">{place}</p> : null}
        <h4>Receipt</h4>
        <ul>
          {tenders.map((t, i) => (
            <li key={t.id}>
              <span>{typeof description === 'string' ? description : description[i]}</span>
              <span>{formatMoney(t.amountMinor, t.currency)}</span>
            </li>
          ))}
        </ul>
        <p>
          <b>Paid {formatMoney(total, first.currency)}</b> · {TENDER_KIND[first.tenderKind]}
          {number ? `, number ${number}` : ''}
        </p>
        <p className="caption">
          {instant(first.recordedAt)} · <PersonName id={first.payerPersonId} fallback="Payer" />
        </p>
      </section>
      <div className="rf-actions">
        <Button variant="secondary" onClick={() => window.print()}>
          Print receipt
        </Button>
      </div>
    </div>
  );
}
