/**
 * How a point of sale, access hardware or accounting export command's refusal is shown
 * (SPK-UX-008, §4.9, §4.10). The API names each domain refusal in `details.code`; this states what
 * it means and what the staff member can do, with the API's own figures (what remains to pay, what
 * may still be returned, which accounts have no approved mapping) and the code and correlation
 * reference for support. Nothing was changed by a refused command, and the form keeps its input.
 *
 * Four-eyes refusals (an access policy or accounting mapping approved by its own author) say that
 * another person approves it, not that the screen is unavailable. Everything else (stale version,
 * payment outcome unknown, pending refund, no answer, field validation, not available, turned off)
 * is the Finance area's `CommandError`.
 */
import type { ApiError } from '@sportspark/api-client';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { StatusBadge } from '../../ui/StatusBadge';
import { CommandError as FinanceCommandError } from '../registration-finance/CommandError';
import { formatMoney } from '../registration-finance/format';
import { ledgerAccountLabel } from './labels';
import { codeLabel } from '../../ui/codes';

/** A charge policy named by its key ("tax_fee.city_tax") in words: "The City tax policy". */
function policyWords(key: string | null | undefined): string {
  return key ? `The ${codeLabel(key).toLowerCase()} policy` : 'A charge policy';
}
import { ErrorReference } from '../../ui/ErrorReference';

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function detailCode(error: ApiError | null | undefined): string | null {
  const code = record(error?.details)?.code;
  return typeof code === 'string' ? code : null;
}

function detailNumber(error: ApiError, key: string): number | null {
  const value = record(error.details)?.[key];
  return typeof value === 'number' ? value : null;
}

function detailString(error: ApiError, key: string): string | null {
  const value = record(error.details)?.[key];
  return typeof value === 'string' ? value : null;
}

function detailStrings(error: ApiError, key: string): string[] {
  const value = record(error.details)?.[key];
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
}

interface Explained {
  title: string;
  /** What to do about it; the API's message is shown above it. */
  advice: ReactNode;
}

type Context = { currency?: string | null };

const EXPLAINED: Readonly<Record<string, (error: ApiError, ctx: Context) => Explained>> = {
  // Point of sale (FIN-06)
  SKU_TAKEN: () => ({ title: 'This SKU is already used', advice: 'Choose another SKU.' }),
  REGISTER_CODE_TAKEN: () => ({
    title: 'This register code is already used',
    advice: 'Choose another code for this facility.',
  }),
  REGISTER_SESSION_OPEN: () => ({
    title: 'The register has an open session',
    advice: 'Close the open session with its counted cash first.',
  }),
  SESSION_HAS_OPEN_SALES: (e) => {
    const n = detailNumber(e, 'openSales');
    return {
      title: 'The session still has open sales',
      advice: `Complete or void ${n === null ? 'the open sales' : n === 1 ? 'the 1 open sale' : `the ${n} open sales`} of this session, then close it.`,
    };
  },
  PRODUCT_RETIRED: () => ({
    title: 'The product is retired',
    advice: 'Retired products are not sold. Choose an active product.',
  }),
  PRODUCT_NOT_AT_FACILITY: () => ({
    title: 'The product is not sold at this facility',
    advice: 'Choose a product of this facility or of every facility.',
  }),
  CURRENCY_MISMATCH: () => ({
    title: 'The product is priced in another currency',
    advice: 'A sale is in one currency. Choose a product priced in the sale currency.',
  }),
  CHARGE_POLICY_NOT_APPROVED: (e) => ({
    title: 'A tax or fee of this product is not approved',
    advice: `${policyWords(detailString(e, 'policyKey'))} has no approved version in effect. Nothing was added. Finance approves the tax or fee, or the product is changed.`,
  }),
  CHARGE_POLICY_INVALID: (e) => ({
    title: 'A tax or fee of this product cannot be applied',
    advice: `${policyWords(detailString(e, 'policyKey'))} is not a valid approved tax or fee. Ask finance to correct it.`,
  }),
  CHARGE_POLICY_CURRENCY_MISMATCH: (e) => ({
    title: 'A fixed fee is in another currency',
    advice: `${policyWords(detailString(e, 'policyKey'))} is a fixed amount in another currency than the sale.`,
  }),
  TENDER_EXCEEDS_REMAINING: (e, ctx) => ({
    title: 'The tender exceeds what remains to be paid',
    advice: `Remaining to pay: ${formatMoney(detailNumber(e, 'remainingMinor'), ctx.currency)}.`,
  }),
  CARD_TENDER_NEEDS_CUSTOMER: () => ({
    title: 'A card tender needs the customer',
    advice:
      'The payer of a card payment is a person. Start the sale with its customer to take a card.',
  }),
  SALE_HAS_CARD_TENDER: () => ({
    title: 'A card was charged or is being charged',
    advice: 'This sale cannot be voided. Complete it, then return what was bought.',
  }),
  LINE_NOT_ON_SALE: () => ({
    title: 'A returned line is not on this sale',
    advice: 'Reload the sale and choose its lines again.',
  }),
  RETURN_EXCEEDS_QUANTITY: (e) => ({
    title: 'More units are returned than were sold',
    advice: `Units that can still be returned on that line: ${detailNumber(e, 'returnableQuantity') ?? 'not stated'}.`,
  }),
  NOTHING_TO_RETURN: () => ({
    title: 'Nothing was paid for these units',
    advice: 'Choose units that were paid for.',
  }),
  RETURN_EXCEEDS_TENDER: (e, ctx) => ({
    title: 'The return exceeds what was paid this way',
    advice: `Still refundable by ${detailString(e, 'tenderKind') ?? 'this tender'}: ${formatMoney(detailNumber(e, 'availableMinor'), ctx.currency)}. Choose another tender kind or fewer units.`,
  }),
  CASH_RETURN_NEEDS_OPEN_SESSION: () => ({
    title: 'A cash return needs an open register session',
    advice:
      "Cash is paid from an open register session at the sale's facility. Open one, then return again.",
  }),
  // Two answers share this code (pos-sales.service, refunds.service): no card payment of the sale
  // can be refunded at all, or the card payment chosen holds less than this return. A card refund
  // goes back to one card payment, so the second states what that payment can still refund.
  REFUND_EXCEEDS_REFUNDABLE: (e, ctx) => {
    const available = detailNumber(e, 'availableMinor');
    if (available === null) {
      return {
        title: 'No card payment of this sale can be refunded',
        advice: 'Nothing captured on a card is left to refund. Choose another tender kind.',
      };
    }
    const captured = detailNumber(e, 'capturedMinor');
    const refunded = detailNumber(e, 'refundedMinor');
    return {
      title: 'The return exceeds what one card payment can refund',
      advice: (
        <>
          <p>
            Still refundable to the card payment: {formatMoney(available, ctx.currency)}
            {captured !== null ? `. Captured: ${formatMoney(captured, ctx.currency)}` : ''}
            {refunded !== null ? `. Already refunded: ${formatMoney(refunded, ctx.currency)}` : ''}.
          </p>
          <p>
            {available > 0
              ? 'A card refund goes back to one card payment: return fewer units in this return, then return the rest separately or by another tender kind.'
              : 'Nothing is left to refund to that card payment. Choose another tender kind.'}
          </p>
        </>
      ),
    };
  },
  // Open-amount lines (SPK-PAY-016, proposed amendment PA-08)
  OPEN_AMOUNT_APPROVAL_REQUIRED: () => ({
    title: 'A line waits for a second approval',
    advice:
      'An amount above the ceiling of the person who entered it is on this sale. A second person approves it, or the line is removed, before the sale takes a tender.',
  }),
  OPEN_AMOUNT_CATEGORY_UNKNOWN: () => ({
    title: 'The reason category is not on the approved list',
    advice: 'Reload the sale and choose one of the listed categories.',
  }),
  OPEN_AMOUNT_LINE_QUANTITY: () => ({
    title: 'An other amount is one line',
    advice: 'Remove the line and enter the amount again instead.',
  }),
  OPEN_AMOUNT_POLICY_INVALID: () => ({
    title: 'The approved open-amount policy cannot be used',
    advice:
      'Its categories or ceilings are not in a usable form. Ask finance to approve a corrected version; no other amount is added until then.',
  }),
  OPEN_AMOUNT_POLICY_CURRENCY_MISMATCH: (e) => ({
    title: 'The ceilings are in another currency',
    advice: `The approved ceilings are stated in ${detailString(e, 'policyCurrency') ?? 'another currency'}; this sale is in ${detailString(e, 'saleCurrency') ?? 'its own'}. No other amount is added to it.`,
  }),
  SECOND_PERSON_REQUIRED: () => ({
    title: 'Another person approves this line',
    advice: 'You entered this line. Someone other than the person who entered it approves it.',
  }),
  APPROVAL_NOT_REQUIRED: () => ({
    title: 'This line needs no second approval',
    advice: 'It is within the ceiling of the person who entered it. Reload the sale.',
  }),
  LINE_ALREADY_APPROVED: () => ({
    title: 'This line is already approved',
    advice: 'Reload the sale to see who approved it.',
  }),
  LINE_ALREADY_CHANGED: () => ({
    title: 'The line was changed or removed',
    advice: 'Reload the sale to see its lines as they are now.',
  }),
  RECEIPT_NOT_AVAILABLE: () => ({
    title: 'The sale is not paid',
    advice: 'A receipt exists once the sale is paid.',
  }),

  // Accounting export (FIN-07)
  NOTHING_TO_EXPORT: () => ({
    title: 'Nothing to export in this period',
    advice: 'Every journal entry of the period is already in a live batch, or there is none.',
  }),
  ACCOUNTING_MAPPING_REQUIRED: (e) => ({
    title: 'Unmapped accounts: nothing was prepared',
    advice: (
      <>
        No account is exported under an assumed mapping. Propose a mapping for each account below;
        another person approves it, then prepare again.
        <ul aria-label="Accounts without an approved mapping">
          {detailStrings(e, 'accounts').map((account) => (
            <li key={account} data-ledger-account={account}>
              {ledgerAccountLabel(account)}:{' '}
              <Link
                to={`/finance/accounting-exports/mappings?propose=${encodeURIComponent(account)}`}
              >
                Propose a mapping for {ledgerAccountLabel(account)}
              </Link>
            </li>
          ))}
        </ul>
      </>
    ),
  }),
  FOUR_EYES_REQUIRED: () => ({
    title: 'Another person approves this',
    advice: 'You proposed this mapping. Someone other than its proposer approves it (four eyes).',
  }),
  MAPPING_ALREADY_APPROVED: (e) => ({
    title: 'This account already has an approved mapping',
    advice: `Retire the approved mapping of ${ledgerAccountLabel(detailString(e, 'ledgerAccount') ?? 'the account')} first, then approve this one.`,
  }),
  ENTRIES_ALREADY_IN_BATCH: () => ({
    title: 'Some entries are already in another batch',
    advice: 'Reload the batches; each entry is exported at most once.',
  }),

  // Access hardware (ENT-05)
  device_ref_in_use: () => ({
    title: 'This provider device reference is already registered',
    advice: 'A retired device keeps its reference. Check the reference on the device.',
  }),
  author_cannot_approve: () => ({
    title: 'Another person approves this policy',
    advice: 'You drafted this policy. Someone other than its author approves it (four eyes).',
  }),
  author_required: () => ({
    title: 'A policy is drafted by a named person',
    advice: 'Sign in with your own staff account to draft a policy.',
  }),
  policy_already_active: () => ({
    title: 'Another policy of this device was just approved',
    advice: 'Reload the policies to see the one now in force.',
  }),
};

export interface CommandErrorProps {
  error: ApiError | null | undefined;
  onRetry?: () => void;
  onReload?: () => void;
  /** Currency of amounts the API reports in `details`. */
  currency?: string | null;
}

export function CommandError({ error, onRetry, onReload, currency }: CommandErrorProps) {
  if (!error) return null;
  const code = detailCode(error);
  const explain = code && !error.isCapabilityDisabled ? EXPLAINED[code] : undefined;
  if (!explain) {
    return (
      <FinanceCommandError
        error={error}
        onRetry={onRetry}
        onReload={onReload}
        currency={currency}
      />
    );
  }
  const { title, advice } = explain(error, { currency });
  return (
    <section className="state" aria-live="polite" data-testid="state-validation">
      <StatusBadge tone="danger" label={title} />
      <p>{error.message} Nothing was changed.</p>
      <div>{advice}</div>
      <ErrorReference error={error} detail={code} />
    </section>
  );
}
