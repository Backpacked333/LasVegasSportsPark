/**
 * Staff S 4b: approve a refund request (from the family's "Cancel a week"; SPK-REG-010,
 * SPK-PAY-008, SPK-PAY-009, SPK-SUPPORT-002, §4.9, §4.11).
 *
 * The family's request is a support request (`GET /v1/cases/{id}`) naming the place and the
 * payment. The amount is worked out for staff by the cancellation preview
 * (`GET /v1/enrollments/{id}/cancellation-preview`): the item and its price, the add-ons bought
 * with it and what the policy share was taken of (its `basis`, tour issue 2-11), what the policy
 * gives back, what is kept, and whether it is permitted. Money is never optimistic: every button waits for the
 * service, the dialog is locked meanwhile, and each command carries its own idempotency key.
 *
 * - Refund: cancels the place under its policy (`POST /v1/enrollments/{id}/cancel` with the
 *   accepted consequence), requests the refund through the case (`POST /v1/cases/{id}/request-
 *   refund`, finance's normal command, linked to the case) and resolves the request, which the
 *   family sees in their app. A refund the card service refuses at once moved no money: the page
 *   says so and the request stays open. The freed place follows the organization's waitlist rule
 *   (`GET /v1/waitlist-settings`, PA-19, SPK-REG-013): where the queue offers a freed place by
 *   itself the screen says so and sends nothing; where that is off, or the rule cannot be read,
 *   ticking the box sends the staff offer (`POST /v1/waitlist-entries/{id}/offer`).
 * - Paid at the desk: the request then names no card payment, so the desk payment of the place's
 *   order is found (`GET /v1/cash-tenders?orderId=`) and the money goes back the way it came:
 *   cash, a check from the complex, or the card on the terminal, recorded with its number
 *   (`POST /v1/cash-tenders/{id}/refunds`), which also settles the cancellation's follow-up.
 * - Family credit: cancels the place and issues a credit for the amount (`POST /v1/credits`).
 * - Finance's item about the canceled place asks somebody to give its money back. It ends with the
 *   money: by itself for a desk payment, and here for a credit and a card refund that is made, so
 *   nobody pays the same place twice (§4.7 invariant 12).
 * - The request ends as "something was done" only when the finished card refund is on it: money
 *   handed back at the desk and a credit are no action of the request (SPK-SUPPORT-003), so those
 *   end as an answer that says what was done. A card refund that is not confirmed yet ends nothing:
 *   the API holds the request open until finance knows the outcome (`RELATED_RECORD_IN_RECOVERY`,
 *   §4.11), and going past that is a person's decision on the support case, never this page's.
 * - A place that was canceled before the page was opened (a refused refund, another screen) is said
 *   to be canceled, with where its money and the request are finished; it is no matter of policy.
 * - Change amount requires a note (the reason sent with the refund). Decline requires a note too;
 *   the family sees only that the request is settled, so the screen says to tell them why.
 * - Who may: refunds and credits are finance commands (`finance.refund`, `finance.issue_credit`);
 *   a role without them sees the request with "Ask a manager". Amounts over $200 need a manager
 *   (general manager or administrator): a proposed threshold, not an approved policy.
 */
import { outcomeStillOpen, type ApiError, type Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { usePermissions } from '../../../api/permissions';
import { useApiQuery } from '../../../api/useApiQuery';
import { useApi } from '../../../providers/AppProviders';
import { useKeyedCommands } from '../../../features/operations/commands';
import { nameOf, usePersonNames } from '../../../features/operations/context';
import { CommandError } from '../../../features/operations/feedback';
import { formatMoney, parseMinor } from '../../../features/operations/format';
import { useOperatingFacility } from '../../../features/operations/context';
import { HAND_BACK } from '../../../features/registration-finance/DeskPayments';
import { Icon } from '../../../ui/Icon';
import { StateView } from '../../../ui/StateView';
import { DeskAvatar } from '../../arrival/desk/DeskAvatar';
import { deskClock } from '../../arrival/desk/deskModel';
import './refund-request.css';

type CaseDetail = Schema<'CaseDetail'>;

/** Proposed: refunds above this many minor units need a manager (not an approved policy). */
export const MANAGER_REFUND_THRESHOLD_MINOR = 20_000;
const MANAGER_ROLES = ['general_manager', 'system_administrator'];
/** The place and its money: each needs the answer of the one before it. */
const STEPS: readonly string[] = ['cancel', 'refund', 'return', 'credit'];
type Answered = {
  cancel?: unknown;
  refund?: { action: { status: Schema<'CaseActionStatus'> } };
  return?: unknown;
  credit?: unknown;
};
/** Finance's open question about the money of a canceled place. */
const CANCELLATION_FOLLOW_UP = 'enrollment.cancellation_consequence_pending';

/** Where money taken at the desk goes back to: the way it came (until DEC-009 says otherwise). */
const DESK_TARGET: Record<Schema<'CashTenderKind'>, { choice: string; done: string }> = {
  cash: { choice: 'In cash', done: 'in cash' },
  check: { choice: 'With a check from us', done: 'with a check' },
  external_terminal: {
    choice: 'To the card, on our terminal',
    done: 'to the card, on our terminal',
  },
};

function relatedId(c: CaseDetail, type: string): string | null {
  return c.relatedRecords.find((r) => r.type === type)?.id ?? null;
}

/** The card refund of this request that may have moved money: one not settled yet, else one made. */
function cardRefundOf(c: CaseDetail): Schema<'CaseActionStatus'> | null {
  const states = c.actions.filter((a) => a.actionId === 'finance.refund').map((a) => a.status);
  return (
    states.find((s) => s === 'unknown' || s === 'requested') ??
    states.find((s) => s === 'succeeded') ??
    null
  );
}

/** What is left to do for a place that is canceled already, by the state of its card refund. */
function canceledBeforeText(refund: Schema<'CaseActionStatus'> | null): string {
  if (refund === 'succeeded') {
    return 'This place is canceled and a card refund was made for this request: do not pay it again. End the request on its support case.';
  }
  if (refund === 'unknown' || refund === 'requested') {
    return 'This place is canceled and a card refund for this request is not confirmed yet: do not pay it again. Once it is confirmed, end the request on its support case.';
  }
  return 'This place is already canceled. Check what was given back for it: money still to settle is a task on Today. Then end the request on its support case.';
}

const shortDate = (iso: string) =>
  new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' }).format(
    new Date(`${iso}T12:00:00Z`),
  );

export function RefundRequestScreen() {
  const { caseId = '' } = useParams();
  const request = useApiQuery({ path: '/cases/{id}', request: { path: { id: caseId } } });
  return (
    <section className="rr-backdrop" aria-labelledby="rr-title">
      {request.data ? (
        <RefundRequest request={request.data} onChanged={() => void request.refetch()} />
      ) : (
        <div className="rr-dialog">
          <h1 id="rr-title" className="ops-sr">
            Refund request
          </h1>
          {request.error ? (
            <StateView
              variant="error"
              error={request.error}
              onRetry={() => void request.refetch()}
            />
          ) : (
            <div className="rr-skeleton" aria-busy="true">
              Loading the request…
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function RefundRequest({ request, onChanged }: { request: CaseDetail; onChanged: () => void }) {
  const enrollmentId = relatedId(request, 'enrollment');
  const paymentId = relatedId(request, 'payment_attempt');
  const facility = useOperatingFacility();
  const permissions = usePermissions();
  const me = useApiQuery({ path: '/me' });
  const preview = useApiQuery({
    path: '/enrollments/{id}/cancellation-preview',
    request: { path: { id: enrollmentId ?? '' } },
    enabled: enrollmentId !== null,
  });
  const enrollment = useApiQuery({
    path: '/enrollments/{id}',
    request: { path: { id: enrollmentId ?? '' } },
    enabled: enrollmentId !== null,
  });
  const payment = useApiQuery({
    path: '/payments/{id}',
    request: { path: { id: paymentId ?? '' } },
    enabled: paymentId !== null,
  });
  // SPK-PAY-008, SPK-PAY-012: a place paid at the desk has no card payment; its order does have the
  // payment taken there.
  const orderId = enrollment.data?.orderRef ?? null;
  const deskPayments = useApiQuery({
    path: '/cash-tenders',
    request: { query: { orderId: orderId ?? '', limit: 20 } },
    enabled:
      paymentId === null &&
      orderId !== null &&
      permissions.isPermitted('finance.read_tenders') === true,
  });
  const deskNow =
    [...(deskPayments.data?.items ?? [])]
      .filter((t) => (t.refundableMinor ?? 0) > 0)
      .sort((a, b) => (b.refundableMinor ?? 0) - (a.refundableMinor ?? 0))[0] ?? null;
  const looking =
    paymentId === null &&
    (enrollment.data === undefined ? enrollment.error === null : deskPayments.isFetching);
  const offeringId = preview.data?.existing.offeringId;
  const waitlist = useApiQuery({
    path: '/waitlist-entries',
    request: { query: { offeringId: offeringId ?? '' } },
    enabled: offeringId !== undefined,
  });
  // PA-19 (SPK-REG-013): whether the queue offers a freed place by itself. Unreadable: staff decide.
  const waitlistRule = useApiQuery({
    path: '/waitlist-settings',
    enabled: offeringId !== undefined,
  });
  const offersByItself = waitlistRule.data?.autoOfferNext === true;
  const waiting =
    (waitlist.data as
      { items?: Schema<'WaitlistEntry'>[] } | Schema<'WaitlistEntry'>[] | undefined) ?? [];
  const entries = Array.isArray(waiting) ? waiting : (waiting.items ?? []);
  const next = entries
    .filter((e) => e.status === 'waiting')
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))[0];
  const requester = request.openedBy.personId ?? request.subject.personId;
  const names = usePersonNames(
    [requester, request.subject.personId, next?.participantPersonId].filter(
      (id): id is string => typeof id === 'string',
    ),
  );

  const [giveBack, setGiveBack] = useState<'refund' | 'credit'>('refund');
  const [changing, setChanging] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [note, setNote] = useState('');
  const [slip, setSlip] = useState('');
  const [declining, setDeclining] = useState(false);
  const [offerNext, setOfferNext] = useState(true);
  const [done, setDone] = useState<string | null>(null);
  const [notReturned, setNotReturned] = useState<string | null>(null);
  // The desk payment the money was sent back from: read again, a payment given back is not listed.
  const [returnedFrom, setReturnedFrom] = useState<Schema<'CashTender'> | null>(null);
  const api = useApi();
  const commands = useKeyedCommands({
    invalidate: [
      ['api', '/cases/{id}'],
      ['api', '/credits'],
      ['api', '/refunds'],
      ['api', '/cash-tenders'],
      ['api', '/exceptions'],
    ],
  });

  // §4.9: a step whose answer was lost may have been done. Nothing else can be chosen or sent until
  // "Try again" tells, because a changed request or a second click would be a second payment.
  const open = STEPS.some((k) => outcomeStillOpen(commands.outcome(k).error));
  const returning = commands.outcome('return');
  const desk =
    returnedFrom && (returning.status !== 'error' || outcomeStillOpen(returning.error))
      ? returnedFrom
      : deskNow;

  const consequence = preview.data?.financialConsequence;
  const currency = consequence?.currency ?? preview.data?.existing.price?.currency ?? 'USD';
  // What the share was taken of, as finance states it (tour issue 2-11): the place as charged and
  // the add-ons bought with it. Without it, only the rule's price is known and nothing is said to
  // be kept, so an add-on is never left out of the sum.
  const basis = consequence?.basis ?? null;
  const price = basis ? basis.placeMinor : (preview.data?.existing.price?.basePriceMinor ?? null);
  const addons = basis?.addonsMinor ?? 0;
  const worked = consequence?.amountMinor ?? null;
  const changed = changing ? parseMinor(amountText, currency) : null;
  const amount = changing ? changed : worked;
  const kept =
    basis && worked !== null ? Math.max(0, basis.placeMinor + basis.addonsMinor - worked) : 0;
  const mayRefund = permissions.isPermitted('finance.refund') === true;
  const mayCredit = permissions.isPermitted('finance.issue_credit') === true;
  const isManager = (me.data?.principal.staffRoles ?? []).some((r) => MANAGER_ROLES.includes(r));
  const overThreshold = amount !== null && amount > MANAGER_REFUND_THRESHOLD_MINOR;
  const resolved = request.status === 'resolved' || request.status === 'closed';
  const noteMissing = (changing || declining) && note.trim().length === 0;
  // The provider keeps the card's details; the payment says only that a card paid.
  const target = desk
    ? DESK_TARGET[desk.tenderKind]
    : { choice: 'To the card', done: 'to the card' };
  const handBack = desk ? HAND_BACK[desk.tenderKind] : null;
  const slipMissing = giveBack === 'refund' && handBack?.missing && !slip.trim();
  // Canceled on this page: what is left is the money, so a second try is not held back when the
  // place is read again (as it is each time staff come back to the window).
  const canceledHere = commands.outcome('cancel').status === 'success';
  const canceledBefore = !canceledHere && preview.data?.status === 'canceled';
  const blockedReason = resolved
    ? 'This request is already settled.'
    : !preview.data
      ? null
      : canceledBefore
        ? canceledBeforeText(cardRefundOf(request))
        : !preview.data.permitted && !canceledHere
          ? 'The cancellation policy does not permit canceling this place now.'
          : giveBack === 'refund' && !mayRefund
            ? 'Refunds are a finance command: ask a manager.'
            : giveBack === 'credit' && !mayCredit
              ? 'Credits are a finance command: ask a manager.'
              : giveBack === 'credit' && enrollment.data && !enrollment.data.payerPersonId
                ? 'This registration names no payer, so there is nobody to give a credit to here.'
                : overThreshold && !isManager
                  ? 'Over $200 needs a manager.'
                  : giveBack === 'refund' && !paymentId && !desk
                    ? looking
                      ? null
                      : 'No payment was found for this place, so there is nothing to refund.'
                    : giveBack === 'refund' &&
                        desk &&
                        amount !== null &&
                        amount > (desk.refundableMinor ?? 0)
                      ? `Only ${formatMoney(desk.refundableMinor ?? 0, currency)} of the payment is left to return.`
                      : giveBack === 'refund' && payment.data && payment.data.status !== 'succeeded'
                        ? 'The payment it names has not succeeded, so there is nothing to refund.'
                        : null;

  const reason = (fallback: string) => (note.trim() ? note.trim() : fallback);
  const name = nameOf(names, requester ?? '', 'Family member');
  const childName = request.subject.personId ? nameOf(names, request.subject.personId) : '';

  /** Ends finance's item about this place: its money was given back as `what`. */
  const settleFollowUp = async (cancelledId: string, what: string) => {
    const found = await api
      .get('/exceptions', {
        query: {
          affectedType: 'enrollment',
          affectedId: cancelledId,
          categories: [CANCELLATION_FOLLOW_UP],
          limit: 5,
        },
      })
      .catch(() => null);
    const item = (found?.items ?? []).find(
      (e) => e.status === 'open' || e.status === 'acknowledged',
    );
    if (!item) return;
    await commands.run('followUp', 'post', '/exceptions/{id}/resolve', {
      path: { id: item.id },
      body: { expectedRevision: item.revision, reason: what },
    });
  };

  /** The steps in order; `answered` holds a step whose lost answer "Try again" has just brought. */
  const approve = async (answered: Answered = {}) => {
    if (!preview.data || !enrollment.data || amount === null || amount <= 0) return;
    setNotReturned(null);
    // Whether the request holds the finished command that gave the money back.
    let onRequest = false;
    // Whether finance does not know yet if the card refund went through.
    let unconfirmed = false;
    // Canceled once: a second try after a refused refund goes straight to the money.
    if (!canceledHere && !answered.cancel) {
      const cancelled = await commands.run('cancel', 'post', '/enrollments/{id}/cancel', {
        path: { id: preview.data.enrollmentId },
        body: {
          reason: reason(`Family asked to cancel (request ${request.id.slice(0, 8)})`),
          expectedRevision: enrollment.data.revision,
          acceptedConsequence: {
            kind: preview.data.financialConsequence.kind,
            amountMinor: preview.data.financialConsequence.amountMinor,
            currency: preview.data.financialConsequence.currency,
          },
        },
      });
      if (!cancelled) return;
    }
    if (giveBack === 'refund' && paymentId) {
      const refunded =
        answered.refund ??
        (await commands.run('refund', 'post', '/cases/{id}/request-refund', {
          path: { id: request.id },
          body: {
            paymentAttemptId: paymentId,
            amountMinor: amount,
            reason: reason('Refund as the cancellation policy allows'),
          },
        }));
      if (!refunded) return;
      if (refunded.action.status === 'failed') {
        // Finance answered: the refund was refused, and nothing was reserved or moved.
        setNotReturned(
          `The card service refused the refund of ${formatMoney(amount, currency)}: no money went back. The place is canceled and this request stays open. Try again, or give a family credit.`,
        );
        return;
      }
      onRequest = refunded.action.status === 'succeeded';
      unconfirmed = !onRequest;
      if (onRequest) {
        await settleFollowUp(
          preview.data.enrollmentId,
          `Refund of ${formatMoney(amount, currency)} made to the card on the family's request.`,
        );
      }
    } else if (giveBack === 'refund' && desk && handBack) {
      setReturnedFrom(desk);
      const returned =
        answered.return ??
        (await commands.run('return', 'post', '/cash-tenders/{id}/refunds', {
          path: { id: desk.id },
          body: {
            amountMinor: amount,
            from: 'payment',
            facilityId: desk.facilityId,
            evidence: { reference: slip.trim() || handBack.fallback },
            settlesEnrollmentId: preview.data.enrollmentId,
            reason: reason('Refund as the cancellation policy allows'),
          },
        }));
      if (!returned) return;
    } else if (giveBack === 'credit' && enrollment.data.payerPersonId) {
      const credited =
        answered.credit ??
        (await commands.run('credit', 'post', '/credits', {
          body: {
            ownerPersonId: enrollment.data.payerPersonId,
            amountMinor: amount,
            currency,
            permittedUses: ['registration', 'obligation'],
            sourceKind: 'adjustment',
            reason: reason('Credit for a canceled place'),
          },
        }));
      if (!credited) return;
      await settleFollowUp(
        preview.data.enrollmentId,
        `Family credit of ${formatMoney(amount, currency)} issued on the family's request.`,
      );
    }
    if (offerNext && next && !offersByItself) {
      await commands.run('offer', 'post', '/waitlist-entries/{id}/offer', {
        path: { id: next.id },
        body: { reason: 'A place opened after a cancellation' },
      });
    }
    if (unconfirmed) {
      setDone(
        `Refund of ${formatMoney(amount, currency)} sent to the card, but not confirmed yet: do not pay it again. This request stays open until it is; then end it on its support case. The family gets a message when it has gone through.`,
      );
      onChanged();
      return;
    }
    await commands.run('resolve', 'post', '/cases/{id}/transition', {
      path: { id: request.id },
      body: {
        event: 'resolve',
        expectedRevision: request.revision,
        resolution: {
          kind: onRequest ? 'action_taken' : 'information_provided',
          summary:
            giveBack === 'refund'
              ? desk
                ? `${formatMoney(amount, currency)} was given back ${target.done}.`
                : `Refund of ${formatMoney(amount, currency)} requested to the card.`
              : `Family credit of ${formatMoney(amount, currency)} issued.`,
        },
      },
    });
    setDone(
      giveBack === 'refund'
        ? desk
          ? `${formatMoney(amount, currency)} recorded as given back ${target.done}. The family gets a message about it.`
          : `Refund of ${formatMoney(amount, currency)} sent to the card. The family gets a message when it has gone through.`
        : `Family credit of ${formatMoney(amount, currency)} issued. The family sees it under Payments; no message about it is sent${
            preview.data.financialConsequence.kind === 'refund'
              ? ', and the message that the place is canceled speaks of a refund'
              : ''
          }: call or email them.`,
    );
    onChanged();
  };

  /**
   * "Try again": the same request with the same key (§4.9). For the place and its money the steps
   * after it follow, as if the answer had come at once: left to a second click on "Refund", the
   * money would be sent again under a new key.
   */
  const tryAgain = async (key: string) => {
    const answer = await commands.resend(key);
    if (answer !== undefined && STEPS.includes(key)) await approve({ [key]: answer });
  };

  const decline = async () => {
    if (note.trim().length === 0) return;
    const ok = await commands.run('decline', 'post', '/cases/{id}/transition', {
      path: { id: request.id },
      body: {
        event: 'resolve',
        expectedRevision: request.revision,
        resolution: { kind: 'no_action_needed', summary: note.trim() },
      },
    });
    if (ok) {
      // A customer reads the status of their request, never the staff note (`GET /v1/me/cases/{id}`).
      setDone(
        'Request declined. The family sees only that it is settled, not your note: call or email them to say why.',
      );
      onChanged();
    }
  };

  const errors = (
    ['cancel', 'refund', 'return', 'credit', 'followUp', 'offer', 'resolve', 'decline'] as const
  )
    .map((k) => ({ key: k, error: commands.outcome(k).error }))
    .filter((e): e is { key: (typeof e)['key']; error: ApiError } => e.error !== undefined);
  const busy = commands.anyPending;

  return (
    <div
      className="rr-dialog"
      role="dialog"
      aria-labelledby="rr-title"
      aria-busy={busy || undefined}
    >
      <header className="rr-head">
        <DeskAvatar personId={requester ?? request.id} name={name} size={44} />
        <span>
          <h1 id="rr-title">Refund request · {name}</h1>
          <span className="caption">
            {preview.data?.existing.offeringName ?? request.title}
            {childName ? ` · ${childName.split(' ')[0]}` : ''} · asked{' '}
            {deskClock(request.createdAt, facility.timezone)}
          </span>
        </span>
        <span className="rr-status" data-tone={resolved ? 'success' : 'pending'}>
          {resolved ? '✓ Settled' : '◷ Pending'}
        </span>
      </header>
      <div className="rr-body">
        <blockquote className="rr-quote">“{request.description}”</blockquote>
        {preview.error ? (
          <CommandError
            error={preview.error}
            onRetry={() => void preview.refetch()}
            subject="The amount"
          />
        ) : !preview.data ? (
          <div className="rr-skeleton" aria-busy="true">
            Working out the amount…
          </div>
        ) : (
          <div className="rr-lines">
            <div className="rr-line">
              <span>
                {preview.data.existing.offeringName} · {shortDate(preview.data.existing.startsOn)}–
                {shortDate(preview.data.existing.endsOn)}
              </span>
              <b>{price !== null ? formatMoney(price, currency) : '—'}</b>
            </div>
            {addons > 0 ? (
              <div className="rr-line">
                <span>Add-ons bought with the place</span>
                <b>{formatMoney(addons, currency)}</b>
              </div>
            ) : null}
            {basis && basis.uniformMinor > 0 ? (
              <div className="rr-line">
                <span>Uniform (not in the share; finance reviews it)</span>
                <b>{formatMoney(basis.uniformMinor, currency)}</b>
              </div>
            ) : null}
            {kept > 0 ? (
              <div className="rr-line" data-tone="warning">
                <span>Kept under the cancellation policy</span>
                <b>−{formatMoney(kept, currency)}</b>
              </div>
            ) : null}
            <div
              className="rr-line"
              data-tone={
                preview.data.permitted
                  ? 'success'
                  : canceledHere || canceledBefore
                    ? undefined
                    : 'danger'
              }
            >
              <span>
                <b>Policy:</b> {consequence?.explanation ?? 'No refund rule'}{' '}
                {preview.data.permitted ? '✓' : canceledHere || canceledBefore ? '' : '✕'}
              </span>
              <b>{worked !== null ? formatMoney(worked, currency) : '—'}</b>
            </div>
          </div>
        )}
        <span className="caption">Give back as</span>
        <div className="rr-segments" role="radiogroup" aria-label="Give back as">
          <button
            type="button"
            role="radio"
            aria-checked={giveBack === 'refund'}
            onClick={() => setGiveBack('refund')}
            disabled={busy || resolved || open}
          >
            {target.choice} · {amount !== null ? formatMoney(amount, currency) : '—'}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={giveBack === 'credit'}
            onClick={() => setGiveBack('credit')}
            disabled={busy || resolved || open}
          >
            Family credit · {amount !== null ? formatMoney(amount, currency) : '—'}
          </button>
        </div>
        {giveBack === 'refund' && handBack && !resolved && !done ? (
          <div className="rr-change">
            <p className="caption">{handBack.how}</p>
            <label>
              <span className="caption">
                {handBack.number}
                {handBack.missing ? ' (required)' : ' (if you wrote a paper receipt)'}
              </span>
              <input value={slip} onChange={(e) => setSlip(e.target.value)} disabled={busy} />
            </label>
          </div>
        ) : null}
        {next && offersByItself ? (
          <p className="caption rr-waitlist">
            <Icon name="event_available" size={18} /> The place goes to the next family by itself (
            {nameOf(names, next.participantPersonId)} is next).
          </p>
        ) : next ? (
          <label className="rr-waitlist">
            <input
              type="checkbox"
              checked={offerNext}
              onChange={(e) => setOfferNext(e.target.checked)}
              disabled={busy || resolved}
            />
            <Icon name="event_available" size={18} />
            The place goes to the waitlist ({nameOf(names, next.participantPersonId)} is next).
          </label>
        ) : (
          <p className="caption rr-waitlist">
            <Icon name="event_available" size={18} /> Nobody is waiting for this place.
          </p>
        )}
        {changing || declining ? (
          <div className="rr-change">
            {changing ? (
              <label>
                <span className="caption">Amount</span>
                <input
                  inputMode="decimal"
                  value={amountText}
                  onChange={(e) => setAmountText(e.target.value)}
                  aria-invalid={changed === null || undefined}
                />
              </label>
            ) : null}
            <label>
              <span className="caption">
                {declining
                  ? 'Why it is declined (for staff; the family does not see it)'
                  : 'Note (required)'}
              </span>
              <textarea
                value={note}
                onChange={(e) => setNote(e.target.value)}
                aria-invalid={noteMissing || undefined}
                rows={2}
              />
            </label>
          </div>
        ) : null}
        {blockedReason && !done ? <p className="rr-blocked">{blockedReason}</p> : null}
        {notReturned && !done ? (
          <p className="rr-blocked" role="alert">
            {notReturned}
          </p>
        ) : null}
        {done ? (
          <p className="rr-done" role="status">
            ✓ {done}
          </p>
        ) : null}
        {errors.map(({ key, error }) => (
          <CommandError
            key={key}
            error={error}
            // A step that was refused is sent again with the button below, as it is chosen then.
            onRetry={
              STEPS.includes(key) && !outcomeStillOpen(error) ? undefined : () => void tryAgain(key)
            }
          />
        ))}
      </div>
      <footer className="rr-foot">
        {declining ? (
          <button
            type="button"
            className="rr-text"
            onClick={() => setDeclining(false)}
            disabled={busy}
          >
            Back
          </button>
        ) : (
          <button
            type="button"
            className="rr-text"
            onClick={() => {
              setChanging((v) => !v);
              if (!changing && worked !== null) setAmountText((worked / 100).toFixed(2));
            }}
            disabled={busy || resolved || open || done !== null}
          >
            {changing ? 'Use the worked-out amount' : 'Change amount'}
          </button>
        )}
        <span className="rr-spacer" />
        {declining ? (
          <button
            type="button"
            className="rr-button rr-danger"
            disabled={busy || note.trim().length === 0 || resolved}
            onClick={() => void decline()}
          >
            Decline request
          </button>
        ) : (
          <>
            <button
              type="button"
              className="rr-button rr-secondary"
              onClick={() => setDeclining(true)}
              disabled={busy || resolved || open || done !== null}
            >
              Decline
            </button>
            <button
              type="button"
              className="rr-button rr-primary"
              disabled={
                busy ||
                open ||
                blockedReason !== null ||
                noteMissing ||
                Boolean(slipMissing) ||
                (giveBack === 'refund' && looking) ||
                amount === null ||
                amount <= 0 ||
                done !== null
              }
              aria-busy={busy || undefined}
              onClick={() => void approve()}
            >
              {busy ? <span className="button-spinner" aria-hidden="true" /> : null}
              {giveBack === 'refund' ? (desk ? 'Give back' : 'Refund') : 'Credit'}{' '}
              {amount !== null ? formatMoney(amount, currency) : ''}
            </button>
          </>
        )}
      </footer>
      <Link to={`/support/cases/${request.id}`} className="rr-back">
        Open its support case
      </Link>
      <Link to="/finance/refund-requests" className="rr-back">
        All refund requests
      </Link>
    </div>
  );
}

/** The open refund requests: support requests about payments that name a place. */
export function RefundRequestsScreen() {
  const cases = useApiQuery({
    path: '/cases',
    request: { query: { category: 'payment', limit: 50 } },
  });
  const open = (cases.data?.items ?? []).filter(
    (c) =>
      c.status !== 'resolved' &&
      c.status !== 'closed' &&
      c.relatedRecords.some((r) => r.type === 'enrollment'),
  );
  return (
    <section className="rr-list" aria-labelledby="rr-list-title">
      <h1 id="rr-list-title">Refund requests</h1>
      {cases.error ? (
        <StateView variant="error" error={cases.error} onRetry={() => void cases.refetch()} />
      ) : !cases.data ? (
        <div className="rr-skeleton" aria-busy="true">
          Loading requests…
        </div>
      ) : open.length === 0 ? (
        <StateView
          variant="empty"
          title="No refund requests waiting"
          description="Requests from families to cancel a place show here."
        />
      ) : (
        <ul>
          {open.map((c) => (
            <li key={c.id}>
              <Link to={`/finance/refund-requests/${c.id}`}>
                <b>{c.title}</b>
                <span className="caption">{c.description}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
