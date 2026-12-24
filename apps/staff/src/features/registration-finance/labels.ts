/**
 * Staff-visible status labels for the registration and finance screens (SCR-S-14, SCR-S-15,
 * SCR-S-24 to SCR-S-27, SCR-S-35 to SCR-S-38). Staff labels are the machine state names of
 * docs/package-a/journeys.md section 3 (SPK-UX-010), always shown through `StatusBadge` with a
 * glyph and text, never by colour alone (SPK-UX-009, SPK-UX-004: "payment processing",
 * "awaiting placement" and "confirmed" never look alike).
 *
 * The transition tables mirror the §4.6 machines (OfferingPublicationMachine in
 * apps/api/src/modules/catalog/catalog.state-machines.ts; the others in
 * packages/contracts/src/state-machines.ts). They only decide which commands are worth offering
 * for a state; the API remains the authority and answers INVALID_TRANSITION or ACCESS_DENIED.
 */
import type { Schema } from '@sportspark/api-client';
import type { StatusTone } from '../../ui/StatusBadge';
import { formatMoney } from './format';

export interface Badge {
  tone: StatusTone;
  label: string;
}

type Labels<K extends string> = Record<K, Badge>;

export const PROGRAM_STATUS: Labels<Schema<'ProgramStatus'>> = {
  draft: { tone: 'pending', label: 'draft' },
  active: { tone: 'success', label: 'active' },
  archived: { tone: 'neutral', label: 'archived' },
};

export const PUBLICATION_STATE: Labels<Schema<'PublicationState'>> = {
  draft: { tone: 'pending', label: 'draft' },
  published: { tone: 'info', label: 'published' },
  registration_open: { tone: 'success', label: 'registration_open' },
  registration_paused: { tone: 'warning', label: 'registration_paused' },
  closed: { tone: 'neutral', label: 'closed' },
  archived: { tone: 'neutral', label: 'archived' },
};

export type PublicationCommand =
  | 'publish'
  | 'registration/open'
  | 'registration/pause'
  | 'registration/resume'
  | 'close'
  | 'archive';

/** OfferingPublicationMachine (SPK-CAT-004): publication and registration are distinct actions. */
export const PUBLICATION_COMMANDS: Record<
  Schema<'PublicationState'>,
  readonly { command: PublicationCommand; label: string }[]
> = {
  draft: [
    { command: 'publish', label: 'Validate and publish' },
    { command: 'archive', label: 'Archive' },
  ],
  published: [
    { command: 'registration/open', label: 'Open registration' },
    { command: 'close', label: 'Close' },
  ],
  registration_open: [
    { command: 'registration/pause', label: 'Pause registration' },
    { command: 'close', label: 'Close' },
  ],
  registration_paused: [
    { command: 'registration/resume', label: 'Resume registration' },
    { command: 'close', label: 'Close' },
  ],
  closed: [{ command: 'archive', label: 'Archive' }],
  archived: [],
};

/** States in which the offering's configuration may still be edited (catalog module). */
export const EDITABLE_PUBLICATION_STATES: readonly Schema<'PublicationState'>[] = [
  'draft',
  'published',
  'registration_open',
  'registration_paused',
];

export const SESSION_STATUS: Labels<Schema<'OfferingSessionStatus'>> = {
  scheduled: { tone: 'info', label: 'scheduled' },
  canceled: { tone: 'neutral', label: 'canceled' },
  completed: { tone: 'success', label: 'completed' },
};

export const POLICY_STATUS: Labels<Schema<'PolicyApprovalStatus'>> = {
  draft: { tone: 'pending', label: 'draft' },
  approved: { tone: 'success', label: 'approved' },
  retired: { tone: 'neutral', label: 'retired' },
};

export const APPLICATION_STATUS: Labels<Schema<'ApplicationStatus'>> = {
  draft: { tone: 'neutral', label: 'draft' },
  submitted: { tone: 'pending', label: 'submitted' },
  awaiting_review: { tone: 'pending', label: 'awaiting_review' },
  accepted: { tone: 'success', label: 'accepted' },
  declined: { tone: 'neutral', label: 'declined' },
  withdrawn: { tone: 'neutral', label: 'withdrawn' },
};

/** ApplicationMachine: accept and decline from `submitted` or `awaiting_review`. */
export function applicationDecidable(status: Schema<'ApplicationStatus'>): boolean {
  return status === 'submitted' || status === 'awaiting_review';
}

export const ENROLLMENT_STATUS: Labels<Schema<'EnrollmentStatus'>> = {
  pending: { tone: 'pending', label: 'pending' },
  confirmed: { tone: 'success', label: 'confirmed' },
  canceled: { tone: 'neutral', label: 'canceled' },
  transferred: { tone: 'neutral', label: 'transferred' },
  completed: { tone: 'neutral', label: 'completed' },
};

export const BASKET_STATUS: Labels<Schema<'BasketStatus'>> = {
  open: { tone: 'info', label: 'open' },
  held: { tone: 'pending', label: 'held' },
  checking_out: { tone: 'pending', label: 'checking_out' },
  fulfilled: { tone: 'success', label: 'fulfilled' },
  partially_fulfilled: { tone: 'warning', label: 'partially_fulfilled' },
  expired: { tone: 'neutral', label: 'expired' },
  released: { tone: 'neutral', label: 'released' },
  abandoned: { tone: 'neutral', label: 'abandoned' },
};

export const LINE_OUTCOME: Labels<Schema<'BasketLineOutcome'>> = {
  pending: { tone: 'pending', label: 'pending' },
  held: { tone: 'pending', label: 'held' },
  confirmed: { tone: 'success', label: 'confirmed' },
  failed: { tone: 'danger', label: 'failed' },
  released: { tone: 'neutral', label: 'released' },
};

export const HOLD_STATUS: Labels<Schema<'HoldStatus'>> = {
  active: { tone: 'pending', label: 'Hold active' },
  committed: { tone: 'success', label: 'Hold committed' },
  released: { tone: 'neutral', label: 'Hold released, terminal' },
  expired: { tone: 'neutral', label: 'Hold expired, terminal' },
};

export const WAITLIST_ENTRY_STATUS: Labels<Schema<'WaitlistEntryStatus'>> = {
  waiting: { tone: 'info', label: 'waiting' },
  offered: { tone: 'pending', label: 'offered' },
  accepted: { tone: 'success', label: 'accepted' },
  expired: { tone: 'neutral', label: 'expired' },
  withdrawn: { tone: 'neutral', label: 'withdrawn' },
  removed: { tone: 'neutral', label: 'removed' },
};

export const WAITLIST_OFFER_STATUS: Labels<Schema<'WaitlistOfferStatus'>> = {
  offered: { tone: 'pending', label: 'Offer open, reserved place' },
  accepted: { tone: 'success', label: 'accepted' },
  expired: { tone: 'neutral', label: 'expired' },
  declined: { tone: 'neutral', label: 'declined' },
};

export const QUOTE_STATUS: Labels<Schema<'QuoteStatus'>> = {
  active: { tone: 'info', label: 'Quote active' },
  expired: { tone: 'warning', label: 'Quote expired' },
  consumed: { tone: 'neutral', label: 'Quote consumed' },
};

export const CHECKOUT_STATUS: Labels<Schema<'CheckoutStatus'>> = {
  prepared: { tone: 'pending', label: 'prepared' },
  awaiting_payment: { tone: 'pending', label: 'Checkout awaiting payment' },
  finalizing: { tone: 'pending', label: 'Checkout finalizing' },
  completed: { tone: 'success', label: 'completed' },
  recovery_required: {
    tone: 'danger',
    label: 'Recovery required: received money plus incomplete fulfillment',
  },
  compensated: { tone: 'neutral', label: 'Compensated' },
  aborted: { tone: 'neutral', label: 'aborted' },
};

export const PAYMENT_STATUS: Labels<Schema<'PaymentAttemptStatus'>> = {
  created: { tone: 'pending', label: 'Attempt created' },
  action_required: { tone: 'pending', label: 'Attempt waiting for the payer' },
  processing: { tone: 'pending', label: 'Attempt processing' },
  succeeded: { tone: 'success', label: 'Attempt succeeded' },
  failed: { tone: 'danger', label: 'Attempt failed' },
  canceled: { tone: 'neutral', label: 'Attempt canceled' },
  unknown: { tone: 'warning', label: 'Attempt unknown: reconcile before any retry' },
};

/** What an attempt that waits for its payer waits for (`waitingFor`, SPK-PAY-007). */
export function waitingWords(waitingFor: 'card_page' | 'bank' | null | undefined): string {
  if (waitingFor === 'card_page') return 'The payer has a card page open to enter their card.';
  if (waitingFor === 'bank') return "The payer's bank asks them to confirm this payment.";
  return 'The payer has a step left at the payment provider.';
}

/** SPK-PAY-008/010/011: where a questioned card payment stands. */
export const DISPUTE_STATUS: Labels<Schema<'PaymentDisputeStatus'>> = {
  inquiry: { tone: 'warning', label: 'The bank asks a question' },
  needs_response: { tone: 'danger', label: 'Needs an answer' },
  under_review: { tone: 'pending', label: 'The bank is deciding' },
  appealed: { tone: 'warning', label: 'Being looked at again' },
  won: { tone: 'success', label: 'Won: the money came back' },
  lost: { tone: 'danger', label: 'Lost' },
  closed: { tone: 'neutral', label: 'Closed without a decision' },
};

/** What to do next about a dispute; null when there is nothing left to do. */
export function disputeNextStep(status: Schema<'PaymentDisputeStatus'>): string | null {
  switch (status) {
    case 'inquiry':
      return 'Answer the question at the payment provider before the bank takes the money back.';
    case 'needs_response':
      return 'The bank took the money back for now. Send the evidence at the payment provider.';
    case 'under_review':
      return 'The evidence was sent. The bank answers in its own time.';
    case 'appealed':
      return 'Check at the payment provider whether it needs anything more.';
    case 'lost':
      return 'The customer kept the money. Decide whether they still owe it.';
    default:
      return null;
  }
}

/** The card networks' usual reasons, in words; any other is written out. */
const DISPUTE_REASONS: Readonly<Record<string, string>> = {
  credit_not_processed: 'says a refund never came',
  duplicate: 'says they were charged twice',
  fraudulent: 'says they did not make this payment',
  general: 'gave no reason',
  product_not_received: 'says they did not get what they paid for',
  product_unacceptable: 'says it was not as described',
  subscription_canceled: 'says they had canceled',
  unrecognized: 'does not recognize the payment',
};

export function disputeReason(reason: string): string {
  const known = DISPUTE_REASONS[reason];
  return known ? `the customer ${known}` : `reason: ${reason.replace(/_/gu, ' ')}`;
}

/** PaymentAttemptMachine: an outcome that is not terminal may still need reconciliation. */
export function paymentUnresolved(status: Schema<'PaymentAttemptStatus'>): boolean {
  return status !== 'succeeded' && status !== 'failed' && status !== 'canceled';
}

export const REFUND_STATUS: Labels<Schema<'RefundStatus'>> = {
  requested: { tone: 'pending', label: 'Refund requested' },
  processing: { tone: 'pending', label: 'Refund processing' },
  succeeded: { tone: 'success', label: 'Refund succeeded' },
  failed: { tone: 'danger', label: 'Refund failed' },
  canceled: { tone: 'neutral', label: 'Refund canceled' },
  unknown: { tone: 'warning', label: 'Refund unknown: reservation retained' },
};

/**
 * R4-PROVIDER-OUTCOMES-02 (§4.11, SPK-PAY-008): a refund the provider reported failed after it was
 * recorded succeeded keeps its status but returned no money (`reversedAt`), so it is never shown as
 * refunded.
 */
export const REFUND_REVERSED: Badge = {
  tone: 'danger',
  label: 'Refund reversed: provider reported it failed',
};

/** The badge for a refund, its reversal first. */
export function refundBadge(
  status: Schema<'RefundStatus'>,
  reversedAt: string | null | undefined,
): Badge {
  return reversedAt ? REFUND_REVERSED : REFUND_STATUS[status];
}

export const RESERVATION_STATUS: Record<'reserved' | 'settled' | 'released', Badge> = {
  reserved: { tone: 'pending', label: 'Amount reserved' },
  settled: { tone: 'success', label: 'Reservation settled' },
  released: { tone: 'neutral', label: 'Reservation released' },
};

export const OBLIGATION_STATUS: Labels<Schema<'ObligationStatus'>> = {
  open: { tone: 'pending', label: 'open' },
  settled: { tone: 'success', label: 'settled' },
  written_off: { tone: 'neutral', label: 'written_off' },
  canceled: { tone: 'neutral', label: 'canceled' },
};

export const OBLIGATION_MODE: Record<Schema<'ObligationMode'>, string> = {
  individual: 'Individual player billing',
  single_team_payer: 'One responsible team payer',
  team_with_contributions: 'Team obligation with player contributions',
};

export const INSTALLMENT_STATUS: Labels<Schema<'Installment'>['status']> = {
  scheduled: { tone: 'info', label: 'scheduled' },
  paid: { tone: 'success', label: 'paid' },
  failed: { tone: 'danger', label: 'Financial state failed installment' },
  canceled: { tone: 'neutral', label: 'canceled' },
};

export const CREDIT_STATUS: Labels<Schema<'CreditStatus'>> = {
  pending_approval: { tone: 'pending', label: 'pending_approval' },
  active: { tone: 'success', label: 'active' },
  exhausted: { tone: 'neutral', label: 'exhausted' },
  expired: { tone: 'neutral', label: 'expired' },
  revoked: { tone: 'neutral', label: 'revoked' },
};

export const SETTLEMENT_STATUS: Labels<Schema<'SettlementReconciliation'>['status']> = {
  balanced: { tone: 'success', label: 'balanced' },
  discrepancy: { tone: 'danger', label: 'discrepancy' },
};

export const EXCEPTION_STATUS: Labels<Schema<'ExceptionStatus'>> = {
  open: { tone: 'warning', label: 'open' },
  acknowledged: { tone: 'info', label: 'acknowledged' },
  resolved: { tone: 'success', label: 'resolved' },
  closed: { tone: 'neutral', label: 'closed' },
};

export const EXCEPTION_SEVERITY: Labels<Schema<'ExceptionSeverity'>> = {
  info: { tone: 'info', label: 'Severity info' },
  warning: { tone: 'warning', label: 'Severity warning' },
  high: { tone: 'danger', label: 'Severity high' },
  critical: { tone: 'danger', label: 'Severity critical' },
};

const ELIGIBILITY_SEVERITY: Record<string, Badge> = {
  blocking: { tone: 'danger', label: 'Blocking' },
  warning: { tone: 'warning', label: 'Warning' },
  info: { tone: 'info', label: 'Information' },
};

/** Eligibility and placement reason severity; anything else is shown as unknown, never as fine. */
export function severityBadge(severity: string): Badge {
  return ELIGIBILITY_SEVERITY[severity] ?? { tone: 'pending', label: 'Unknown' };
}

export const CONSEQUENCE_KIND: Record<NonNullable<Schema<'FinancialConsequence'>>['kind'], Badge> =
  {
    none: { tone: 'neutral', label: 'No financial change' },
    refund: { tone: 'info', label: 'Refund' },
    credit: { tone: 'info', label: 'Credit' },
    charge: { tone: 'warning', label: 'Additional charge' },
    review_required: { tone: 'pending', label: 'Finance review required' },
  };

export const REGISTRATION_INTENT: Record<Schema<'RegistrationIntent'>, string> = {
  individual_league: 'Individual league entry',
  join_team: 'Join a known team',
  create_team_entry: 'Create a team entry',
  youth: 'Youth enrollment',
  trial: 'Trial',
  makeup: 'Makeup',
  pickup: 'Pickup',
  rental_request: 'Rental request',
  membership: 'Membership (when applicable)',
  package_purchase: 'Session package (when applicable)',
  party_request: 'Party request (when applicable)',
};

export const OFFERING_KIND: Record<Schema<'OfferingKind'>, string> = {
  season: 'Season participation',
  term: 'Term program',
  camp: 'Camp',
  session: 'Individual session',
  trial: 'Trial',
  makeup: 'Makeup',
  pickup: 'Pickup session',
  private_coaching: 'Private or small-group coaching',
  rental: 'Rental (when applicable)',
  package: 'Package (when applicable)',
  membership: 'Membership (when applicable)',
  party: 'Party (when applicable)',
};

export const CAPACITY_UNIT: Record<Schema<'CapacityUnitKind'>, string> = {
  team_entries: 'Team entries',
  roster_places: 'Roster places',
  seats: 'Offering seats',
  session_seats: 'Session seats',
  camp_group_places: 'Camp-group places',
  rental_resources: 'Rental resources',
};

export const LEDGER_ACCOUNT: Record<Schema<'LedgerAccount'>, string> = {
  customer_receivable: 'Customer receivable',
  cash_processor: 'Cash at processor',
  deferred_revenue: 'Deferred revenue',
  credits_payable: 'Credits payable',
  processor_fees: 'Processor fees',
  refunds: 'Refunds',
  cash_on_hand: 'Cash on hand',
  overpayment_liability: 'Overpayment liability',
  pos_revenue: 'Point-of-sale revenue',
  taxes_payable: 'Taxes payable',
  fees_payable: 'Fees payable',
  disputed_funds: 'Held for card disputes',
  dispute_losses: 'Lost card disputes',
};

export const TENDER_KIND: Record<Schema<'CashTenderKind'>, string> = {
  cash: 'Cash',
  check: 'Check',
  external_terminal: 'Card on our own terminal',
};

/** Order payment state (SPK-PAY-002); `awaiting_payment` never reads as paid. */
export const ORDER_PAYMENT_STATUS: Labels<Schema<'Order'>['paymentStatus']> = {
  awaiting_payment: { tone: 'pending', label: 'Payment awaiting_payment' },
  paid: { tone: 'success', label: 'Payment paid' },
  canceled: { tone: 'neutral', label: 'Payment canceled' },
};

/** The order's payment badge; what a desk payment taken back made owed again is never "paid". */
export function orderPaymentLabel(
  order: Pick<Schema<'Order'>, 'paymentStatus' | 'owedAgainMinor' | 'currency'>,
): Badge {
  return order.paymentStatus === 'paid' && order.owedAgainMinor
    ? {
        tone: 'warning',
        label: `Payment taken back, ${formatMoney(order.owedAgainMinor, order.currency)} owed`,
      }
    : ORDER_PAYMENT_STATUS[order.paymentStatus];
}

/** Order fulfillment state (§4.11): `recovery_required` is money received, fulfillment incomplete. */
export const ORDER_FULFILLMENT_STATUS: Labels<Schema<'Order'>['fulfillmentStatus']> = {
  pending: { tone: 'pending', label: 'Fulfillment pending' },
  fulfilled: { tone: 'success', label: 'Fulfillment fulfilled' },
  recovery_required: { tone: 'danger', label: 'Fulfillment recovery_required' },
  compensated: { tone: 'neutral', label: 'Fulfillment compensated' },
  canceled: { tone: 'neutral', label: 'Fulfillment canceled' },
};

/** Inbox processing state of a provider event (§4.12); the payload is never shown (§4.14). */
export const PROVIDER_EVENT_STATUS: Labels<Schema<'ProviderEventStatus'>> = {
  received: { tone: 'pending', label: 'Event received' },
  processed: { tone: 'success', label: 'Event processed' },
  failed: { tone: 'danger', label: 'Event failed' },
  ignored: { tone: 'neutral', label: 'Event ignored' },
  dead: { tone: 'danger', label: 'Event dead-lettered' },
};

/** Session package state (ENR-11, SPK-COND-002). */
export const PACKAGE_STATUS: Labels<Schema<'PackageEntitlementStatus'>> = {
  active: { tone: 'success', label: 'Package active' },
  exhausted: { tone: 'neutral', label: 'Package exhausted' },
  expired: { tone: 'neutral', label: 'Package expired' },
  revoked: { tone: 'neutral', label: 'Package revoked' },
};

/** Makeup state (SPK-YOUTH-004). */
export const MAKEUP_STATUS: Labels<Schema<'MakeupEntitlementStatus'>> = {
  active: { tone: 'success', label: 'Ready to use' },
  exhausted: { tone: 'neutral', label: 'Used' },
  expired: { tone: 'neutral', label: 'Expired' },
  revoked: { tone: 'neutral', label: 'Taken back' },
};

/** Membership suspension state (ENR-12, SPK-COND-001). */
export const SUSPENSION_STATUS: Labels<Schema<'MembershipSuspension'>['status']> = {
  active: { tone: 'warning', label: 'Suspension active' },
  ended: { tone: 'neutral', label: 'Suspension ended' },
};

/** Asynchronous operation state (§4.8, §4.12): only `succeeded` reads as done. */
export const OPERATION_STATUS: Labels<Schema<'Operation'>['status']> = {
  pending: { tone: 'pending', label: 'Operation pending' },
  running: { tone: 'pending', label: 'Operation running' },
  succeeded: { tone: 'success', label: 'Operation succeeded' },
  failed: { tone: 'danger', label: 'Operation failed' },
  recovery_required: { tone: 'danger', label: 'Operation recovery_required' },
  compensated: { tone: 'neutral', label: 'Operation compensated' },
};

/**
 * What a payment or refund was for, in words (walkthrough wording: never "pos sale"). Lower case,
 * to sit inside a sentence ("front desk sale payment"); `purposeLabel` starts with a capital.
 */
const PURPOSE_WORDS: Readonly<Record<string, string>> = {
  checkout: 'online checkout',
  obligation: 'balance',
  contribution: 'team contribution',
  installment: 'installment',
  pos_sale: 'front desk sale',
  customer_refund: 'customer refund',
  compensation: 'compensation',
};

export function purposeWords(purpose: string): string {
  return PURPOSE_WORDS[purpose] ?? purpose.replace(/[._]+/gu, ' ');
}

export function purposeLabel(purpose: string): string {
  const words = purposeWords(purpose);
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
}
