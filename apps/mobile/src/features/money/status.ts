/**
 * Customer-visible status vocabulary for SCR-C-32 to SCR-C-35, from docs/package-a/journeys.md
 * section 3 (SPK-UX-004, SPK-UX-010). Every status is a phrase plus a tone; StatusBadge adds a
 * distinct glyph, so no status is carried by colour alone (SPK-UX-009). "Payment processing",
 * "Awaiting placement" and "Confirmed" use different tones, glyphs and words.
 *
 * Nothing here decides a policy: amounts, expiries and limits are the API's values, formatted.
 */
import type { Schema } from '@sportspark/api-client';
import type { StatusBadgeProps } from '../../ui/StatusBadge';
import { pendingLabel } from '../registration/status';
import { formatDay, formatMoney, hasPassed } from './format';

/*
 * The OpenAPI document marks several shared components themselves as nullable (a `.nullable()`
 * where one schema references them leaks into the component: FinancialConsequence,
 * EligibilityResult, PaymentAttempt, Receipt, SessionBooking, PriceSnapshot; reported). The
 * non-null forms are named here once; fields that are nullable in the contract stay nullable.
 */
export type Enrollment = Schema<'Enrollment'>;
export type FinancialConsequence = NonNullable<Schema<'FinancialConsequence'>>;
export type EligibilityResult = NonNullable<Schema<'EligibilityResult'>>;
export type Obligation = Schema<'Obligation'>;
export type Installment = Schema<'Installment'>;
export type InstallmentPlan = Schema<'InstallmentPlan'>;
export type PaymentAttempt = NonNullable<Schema<'PaymentAttempt'>>;
export type Receipt = NonNullable<Schema<'Receipt'>>;
export type Credit = Schema<'Credit'>;
export type MakeupEntitlement = Schema<'MakeupEntitlement'>;
export type SessionBooking = NonNullable<Schema<'SessionBooking'>>;
export type PlacementRequest = Schema<'PlacementRequest'>;

/** `POST /enrollments/{id}/transfer`: the API always sends eligibility and the consequence. */
export type TransferPreview = Omit<
  Schema<'TransferPreview'>,
  'eligibility' | 'financialConsequence' | 'newEnrollment' | 'previousEnrollment'
> & {
  eligibility: EligibilityResult;
  financialConsequence: FinancialConsequence;
  newEnrollment: Enrollment | null;
  previousEnrollment: Enrollment | null;
};

/** `GET /enrollments/{id}/cancellation-preview`: the consequence is always present. */
export type CancellationPreview = Omit<Schema<'CancellationPreview'>, 'financialConsequence'> & {
  financialConsequence: FinancialConsequence;
};

/** `POST /obligations/{id}/payments`: the payment is always present; the receipt may be null. */
export type PaymentOutcome = Omit<Schema<'PaymentOutcome'>, 'payment' | 'receipt'> & {
  payment: PaymentAttempt;
  receipt: Receipt | null;
};

type Status = Pick<StatusBadgeProps, 'tone' | 'label'>;

export interface EnrollmentContext {
  /** The offering's name when the API lets this customer read it (published offerings only). */
  offeringName?: string | null;
  /** The name of the offering this enrollment was transferred to, when known. */
  transferTargetName?: string | null;
  /** The placement request of a confirmed enrollment, when it has one (SPK-PLACE-002). */
  placement?: PlacementRequest | null;
  /**
   * The enrollment has a placement request whose record is not known yet (loading, offline, a
   * failed read): it is never shown as plain "Confirmed" (SPK-UX-004, SPK-PLACE-002).
   */
  placementUnknown?: boolean;
  /** Due date of the next scheduled installment of the enrollment's order (SPK-PAY-006). */
  nextInstallmentDueAt?: string | null;
  /** The checkout behind a pending enrollment is `recovery_required` (§4.11). */
  recoveryRequired?: boolean;
  /**
   * Whether that checkout is in recovery is not known yet (a read loading or failed,
   * R3-SCREEN-STATES-04): a pending enrollment waiting for payment is never shown as "payment not
   * finished", since the payment may have been received (§4.11 "do not pay again").
   */
  recoveryUnknown?: boolean;
}

/** A pending enrollment waiting for payment whose recovery is not known yet. */
export const PAYMENT_STATUS_UNKNOWN = 'Registration pending: payment status not known yet';

/**
 * SPK-REG-003: each record keeps its own state. A future installment never makes a confirmed
 * enrollment look unconfirmed ("Confirmed. Next payment due <date>.").
 */
export function enrollmentStatus(enrollment: Enrollment, context: EnrollmentContext = {}): Status {
  switch (enrollment.status) {
    case 'pending':
      // journeys.md: "Registration pending: <reason>", named from the API's `pendingReason`.
      if (context.recoveryRequired) {
        return { tone: 'warning', label: 'Payment received. We are completing your registration.' };
      }
      if (
        context.recoveryUnknown &&
        (enrollment.pendingReason === 'payment' ||
          enrollment.pendingReason === 'payment_processing')
      ) {
        return { tone: 'pending', label: PAYMENT_STATUS_UNKNOWN };
      }
      return { tone: 'pending', label: pendingLabel(enrollment.pendingReason) };
    case 'confirmed': {
      if (context.placementUnknown) {
        return { tone: 'info', label: 'Confirmed. Placement status not available yet.' };
      }
      const placement = context.placement?.status;
      if (placement === 'unassigned' || placement === 'proposed') {
        return {
          tone: 'info',
          label: context.offeringName
            ? `Confirmed in ${context.offeringName}. Awaiting placement.`
            : 'Confirmed. Awaiting placement.',
        };
      }
      if (placement === 'assigned') {
        // journeys.md: "Confirmed: <team or group>", with the team the API names (ENR-02).
        const team = context.placement?.assignedTeamName;
        return { tone: 'success', label: team ? `Confirmed: ${team}` : 'Confirmed: team assigned' };
      }
      if (context.nextInstallmentDueAt) {
        return {
          tone: 'success',
          label: `Confirmed. Next payment due ${formatDay(context.nextInstallmentDueAt)}.`,
        };
      }
      return { tone: 'success', label: 'Confirmed' };
    }
    case 'canceled':
      return { tone: 'neutral', label: 'Canceled' };
    case 'transferred':
      return {
        tone: 'neutral',
        label: context.transferTargetName
          ? `Transferred to ${context.transferTargetName}`
          : 'Transferred',
      };
    case 'completed':
      return { tone: 'neutral', label: 'Completed' };
  }
}

export interface ConsequenceSummary {
  /** "Refund of $40.00", "No money changes", ... */
  headline: string;
  /** The API's own explanation of the consequence (policy wording, never invented here). */
  explanation: string;
  tone: StatusBadgeProps['tone'];
}

/** SPK-REG-010, SPK-PAY-008, SPK-PAY-009: the money consequence, before and after commitment. */
export function consequenceSummary(consequence: FinancialConsequence): ConsequenceSummary {
  const amount =
    consequence.amountMinor !== null && consequence.currency !== null
      ? formatMoney(consequence.amountMinor, consequence.currency)
      : null;
  const explanation = consequence.explanation;
  switch (consequence.kind) {
    case 'none':
      return { headline: 'No money changes', explanation, tone: 'neutral' };
    case 'refund':
      return {
        headline: amount ? `Refund of ${amount}` : 'Refund, amount to be confirmed',
        explanation,
        tone: 'info',
      };
    case 'credit':
      return {
        headline: amount ? `Credit of ${amount} to your account` : 'Credit, amount to be confirmed',
        explanation,
        tone: 'info',
      };
    case 'charge':
      return {
        headline: amount
          ? `Additional charge of ${amount}`
          : 'Additional charge, amount to be confirmed',
        explanation,
        tone: 'warning',
      };
    case 'review_required':
      return {
        headline: 'Any refund or credit is decided by the facility after review',
        explanation,
        tone: 'pending',
      };
  }
}

/** Whether two previews state the same money consequence (kind, amount and currency). */
export function sameConsequence(a: FinancialConsequence, b: FinancialConsequence): boolean {
  return a.kind === b.kind && a.amountMinor === b.amountMinor && a.currency === b.currency;
}

/** The state of an amount due; dates on the facility's clock when `zone` is known (SPK-SCHED-008). */
export function obligationStatus(obligation: Obligation, now: Date, zone?: string): Status {
  switch (obligation.status) {
    case 'open':
      return hasPassed(obligation.dueAt, now)
        ? { tone: 'warning', label: `Payment due since ${formatDay(obligation.dueAt, zone)}` }
        : { tone: 'pending', label: `Due ${formatDay(obligation.dueAt, zone)}` };
    case 'settled':
      return { tone: 'success', label: 'Paid' };
    case 'written_off':
      return { tone: 'neutral', label: 'Written off' };
    case 'canceled':
      return { tone: 'neutral', label: 'Canceled' };
  }
}

/**
 * journeys.md: PaymentAttempt states. `unknown` is never shown as failure (SPK-PAY-007). The API's
 * PaymentAttemptStatus (FIN-01) is authoritative: `created` is on its way like `processing` (the
 * payer waits, `await_payment_confirmation`); only `action_required` asks the payer to act. The
 * same words are used by `liveAttemptStatus` and the registration screens (SPK-UX-010).
 */
export function paymentStatus(status: PaymentAttempt['status']): Status {
  switch (status) {
    case 'action_required':
      return { tone: 'warning', label: 'Payment needs your action' };
    case 'created':
    case 'processing':
      return { tone: 'pending', label: 'Payment processing' };
    case 'succeeded':
      return { tone: 'success', label: 'Payment received' };
    case 'failed':
      return { tone: 'danger', label: 'Payment failed' };
    case 'canceled':
      return { tone: 'neutral', label: 'Payment canceled' };
    case 'unknown':
      return { tone: 'warning', label: 'Payment outcome being confirmed. Do not pay again.' };
  }
}

/** A payment that may still take effect: another payment must not be started (SPK-PAY-007). */
export function paymentIsUnresolved(status: PaymentAttempt['status']): boolean {
  return (
    status === 'created' ||
    status === 'action_required' ||
    status === 'processing' ||
    status === 'unknown'
  );
}

/** SPK-PAY-006: a failed installment reads "Payment attention needed", never "Canceled". */
export function installmentStatus(installment: Installment): Status {
  switch (installment.status) {
    case 'scheduled':
      return { tone: 'pending', label: `Scheduled for ${formatDay(installment.dueAt)}` };
    case 'paid':
      return { tone: 'success', label: 'Paid' };
    case 'failed':
      return { tone: 'warning', label: 'Payment attention needed' };
    case 'canceled':
      return { tone: 'neutral', label: 'Canceled' };
  }
}

export function installmentPlanStatus(plan: InstallmentPlan): Status {
  switch (plan.status) {
    case 'active':
      return { tone: 'info', label: 'Installment plan active' };
    case 'completed':
      return { tone: 'success', label: 'Installment plan paid in full' };
    case 'defaulted':
      return { tone: 'warning', label: 'Payment attention needed' };
    case 'canceled':
      return { tone: 'neutral', label: 'Installment plan canceled' };
  }
}

/** The next installment still to be paid, if any (for "Next payment due <date>"). */
export function nextScheduledInstallment(plan: InstallmentPlan): Installment | null {
  const scheduled = plan.installments
    .filter((i) => i.status === 'scheduled')
    .sort((a, b) => a.sequence - b.sequence);
  return scheduled[0] ?? null;
}

/** journeys.md: "Credit: <amount>" (SPK-PAY-009), never mixed with makeup entitlements. */
export function creditStatus(credit: Credit): Status {
  switch (credit.status) {
    case 'pending_approval':
      return { tone: 'pending', label: 'Awaiting approval' };
    case 'active':
      return {
        tone: 'success',
        label: `Credit: ${formatMoney(credit.remainingMinor, credit.currency)}`,
      };
    case 'exhausted':
      return { tone: 'neutral', label: 'Used' };
    case 'expired':
      return { tone: 'neutral', label: 'Expired' };
    case 'revoked':
      return { tone: 'neutral', label: 'Revoked' };
  }
}

export function makeupRemaining(makeup: MakeupEntitlement): number {
  return Math.max(0, makeup.redemptionLimit - makeup.redeemedCount);
}

/** Whether the API's record still allows a redemption attempt (the API decides on submit). */
export function makeupRedeemable(makeup: MakeupEntitlement, now: Date): boolean {
  return (
    makeup.status === 'active' && !hasPassed(makeup.expiresAt, now) && makeupRemaining(makeup) > 0
  );
}

/**
 * The last moment something can be used. Staff choose a last day, which ends at midnight: the
 * instant itself is already the next day, when it no longer works.
 */
export function lastMoment(expiresAt: string): string {
  const end = Date.parse(expiresAt);
  return Number.isNaN(end) ? expiresAt : new Date(end - 1).toISOString();
}

/** journeys.md: "Makeup sessions available: <count>, expires <date>" (SPK-YOUTH-004). */
export function makeupStatus(makeup: MakeupEntitlement, now: Date): Status {
  switch (makeup.status) {
    case 'active':
      if (hasPassed(makeup.expiresAt, now)) return { tone: 'neutral', label: 'Expired' };
      if (makeupRemaining(makeup) === 0)
        return { tone: 'neutral', label: 'All makeup sessions used' };
      return {
        tone: 'success',
        label: `Makeup sessions available: ${makeupRemaining(makeup)}, expires ${formatDay(lastMoment(makeup.expiresAt))}`,
      };
    case 'exhausted':
      return { tone: 'neutral', label: 'All makeup sessions used' };
    case 'expired':
      return { tone: 'neutral', label: 'Expired' };
    case 'revoked':
      return { tone: 'neutral', label: 'Revoked' };
  }
}

export function bookingStatus(status: SessionBooking['status']): Status {
  switch (status) {
    case 'pending':
      return { tone: 'pending', label: 'Booking pending' };
    case 'confirmed':
      return { tone: 'success', label: 'Booked' };
    case 'canceled':
      return { tone: 'neutral', label: 'Canceled' };
    case 'expired':
      return { tone: 'neutral', label: 'Expired' };
  }
}

export const CREDIT_SOURCE_LABELS: Record<Credit['sourceKind'], string> = {
  overpayment: 'From an overpayment',
  compensation: 'From a registration that could not be completed',
  goodwill: 'Goodwill credit from the facility',
  adjustment: 'Account adjustment',
};

export const CREDIT_USE_LABELS: Record<Credit['permittedUses'][number], string> = {
  registration: 'registrations',
  obligation: 'amounts due',
};

export const MAKEUP_ORIGIN_LABELS: Record<MakeupEntitlement['originKind'], string> = {
  session_canceled: 'A session was canceled',
  absence: 'A missed session',
  policy_event: 'Under the program’s makeup policy',
  manual: 'Issued by the facility',
};

/**
 * Why a payment failed, in words (family walkthrough issue 15: "card_declined" was printed under
 * the amount). The provider's code stays for "Details for support"; a code without words of its
 * own reads as a payment that did not go through. Money did not move either way (SPK-PAY-007:
 * only `failed` reaches here).
 */
export function failureWords(reason: string | null | undefined): string {
  switch (reason) {
    case 'card_declined':
    case 'declined':
      return "Your bank said no to this card. You weren't charged.";
    case 'insufficient_funds':
      return "Your bank said there isn't enough money on this card. You weren't charged.";
    case 'expired_card':
      return "This card has expired. You weren't charged.";
    case 'canceled':
    case 'abandoned':
      return "The payment was stopped before it finished. You weren't charged.";
    default:
      // A reason the provider wrote as a sentence is shown as written; a code never is.
      return reason && !/^[a-z0-9_]+$/u.test(reason)
        ? reason
        : "The payment did not go through. You weren't charged.";
  }
}
