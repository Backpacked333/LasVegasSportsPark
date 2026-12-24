import { Inject, Injectable } from '@nestjs/common';
import type { DomainEvent, EventPayload } from '@sportspark/contracts';
import { sql } from 'kysely';
import { CLOCK, Outbox, type Clock, type Trx } from '../../../kernel';
import { TEAM_ENTRY_QUERY_PORT, type TeamEntryQueryPort } from '../../competition';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { FinanceEvents } from '../finance.events';
import { financeSystem } from '../finance.shared';
import { FinanceCustomerScope } from './customer-scope';
import { FinanceNotices } from './finance-notices.service';
import { MoneyFacts } from './money-facts.service';
import { NOTHING_TO_PAY, PAID_BY, aboutPeople, amount, listed } from './notice-words';

type NoticeDue = EventPayload<typeof FinanceEvents.deskPaymentNoticeDue>;

/**
 * One payment that covers several fees is recorded fee by fee, a request after the other. Those of
 * one payer, taken by one person the same way with the same reference, each within this time of the
 * one before, are one payment.
 */
const ONE_PAYMENT_MS = 60_000;
/** The notice waits until the next fee of the same payment would have been recorded. */
const NOTICE_AFTER_MS = ONE_PAYMENT_MS + 30_000;

/** What money was for, and the people its words name. */
export interface PaidFor {
  text: string | null;
  personIds: string[];
}

/**
 * finance.desk_payment_notice_due → the payer (SPK-COMMS-002, SPK-PAY-012): what the front desk
 * received, for whom, how it was paid and what is left to pay, once per payment however many fees
 * it covered. The counterpart of `DeskMoneyNotices.deskMoneyTakenBack`, which names what the money
 * was for in the same words (`paidFor`).
 */
@Injectable()
export class DeskPaymentNotices {
  constructor(
    private readonly notices: FinanceNotices,
    private readonly facts: MoneyFacts,
    private readonly scope: FinanceCustomerScope,
    private readonly outbox: Outbox,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teams: TeamEntryQueryPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  /** In the transaction that records a desk payment: its notice is due in a moment. */
  async announce(
    trx: Trx,
    organizationId: string,
    cashTenderId: string,
    correlationId: string | null,
  ): Promise<void> {
    await this.outbox.enqueue(trx, FinanceEvents.deskPaymentNoticeDue, {
      organizationId,
      aggregateType: 'cash_tender',
      aggregateId: cashTenderId,
      correlationId,
      availableAt: new Date(this.clock.now().getTime() + NOTICE_AFTER_MS),
      payload: { organizationId, cashTenderId },
    });
  }

  async received(trx: Trx, event: DomainEvent<NoticeDue>): Promise<void> {
    const organizationId = event.organizationId;
    const payment = await this.wholePayment(trx, organizationId, event.payload.cashTenderId);
    const lines = [];
    for (const { obligationId, orderId, share, payerPersonId, amountMinor } of payment) {
      const what = await this.paidFor(
        trx,
        organizationId,
        { obligationId, orderId },
        payerPersonId,
      );
      lines.push({
        amountMinor,
        what,
        for: what.text ? ` for ${what.text}` : '',
        left: await this.leftToPay(
          trx,
          organizationId,
          { obligationId, orderId, share },
          payerPersonId,
        ),
      });
    }
    const [first] = payment;
    const [line] = lines;
    if (!first || !line) return;
    const money = (minor: number) => amount(minor, first.currency);
    const sum = (key: 'amountMinor' | 'excessMinor') =>
      payment.reduce((total, tender) => total + tender[key], 0);
    const received = `The front desk received your ${PAID_BY[first.tenderKind]} payment of ${money(sum('amountMinor'))}`;
    const open = lines.filter((l) => l.left.minor > 0);
    const rest = (left: { minor: number; share?: string }) =>
      `${money(left.minor)}${left.share ? ` of ${left.share} share` : ''} is still to pay`;
    await this.notices.compose(
      trx,
      financeSystem(organizationId, 'finance.notify_desk_payment'),
      event,
      {
        kind: 'payment_attention',
        facilityId: first.facilityId,
        subject: line.left.ownShareId
          ? { type: 'contribution_request', id: line.left.ownShareId }
          : first.obligationId
            ? { type: 'obligation', id: first.obligationId }
            : { type: 'order', id: first.orderId as string },
        audience: { subjectPersonIds: [first.payerPersonId] },
        protected: true,
        title: 'Your payment was received',
        body: [
          lines.length === 1
            ? `${received}${line.for}.`
            : `${received}: ${listed(lines.map((l) => `${money(l.amountMinor)}${l.for}`))}.`,
          open.length === 0
            ? line.left.share && lines.length === 1
              ? `${line.left.share === 'your' ? 'Your' : 'The'} share is paid.`
              : 'Nothing is left to pay for this.'
            : `${listed([...new Set(open.map((l) => `${rest(l.left)}${lines.length > 1 ? l.for : ''}`))])}.`,
          ...(sum('excessMinor') > 0
            ? [
                `You paid ${money(sum('excessMinor'))} more than was owed. It is kept for you as a credit until the facility decides about it.`,
              ]
            : []),
        ].join(' '),
        detailsAfter: {
          ...NOTHING_TO_PAY,
          ...aboutPeople(lines.flatMap((l) => l.what.personIds)),
        },
      },
    );
  }

  /**
   * The desk payments this one belongs to, oldest first and without those taken back since; none
   * when a later one of them speaks for all, or when the registration it paid could not be
   * completed (`checkoutRecoveryRequired` says that the money was received and what happens next).
   */
  private async wholePayment(trx: Trx, organizationId: string, cashTenderId: string) {
    const near = await trx
      .selectFrom('cash_tenders as mine')
      .innerJoin('cash_tenders as t', (join) =>
        join
          .onRef('t.organization_id', '=', 'mine.organization_id')
          .onRef('t.payer_person_id', '=', 'mine.payer_person_id')
          .onRef('t.recorded_by_person_id', '=', 'mine.recorded_by_person_id')
          .onRef('t.facility_id', '=', 'mine.facility_id')
          .onRef('t.tender_kind', '=', 'mine.tender_kind')
          .onRef('t.currency', '=', 'mine.currency')
          .on(sql<boolean>`t.evidence->>'reference' = mine.evidence->>'reference'`)
          .on(
            sql<boolean>`t.recorded_at between mine.recorded_at - interval '1 hour'
              and mine.recorded_at + ${ONE_PAYMENT_MS} * interval '1 millisecond'`,
          ),
      )
      .leftJoin('obligations as o', 'o.id', 't.obligation_id')
      .leftJoin('checkouts as c', 'c.id', 't.checkout_id')
      .leftJoin('receipts as r', 'r.cash_tender_id', 't.id')
      .select([
        't.id as id',
        't.recorded_at as recordedAt',
        't.facility_id as facilityId',
        't.tender_kind as tenderKind',
        't.payer_person_id as payerPersonId',
        't.amount_minor as amountMinor',
        't.currency as currency',
        't.obligation_id as obligationId',
        't.contribution_request_id as share',
        'c.status as checkoutStatus',
      ])
      .select([
        sql<string | null>`coalesce(o.order_id, c.order_id)`.as('orderId'),
        sql<number>`coalesce(r.excess_minor, 0)`.as('excessMinor'),
        sql<boolean>`exists (select 1 from cash_tender_reversals v
          where v.cash_tender_id = t.id and v.kind <> 'refund')`.as('takenBack'),
      ])
      .where('mine.organization_id', '=', organizationId)
      .where('mine.id', '=', cashTenderId)
      .orderBy('t.recorded_at')
      .orderBy('t.id')
      .execute();
    if (near.at(-1)?.id !== cashTenderId) return [];
    const at = near.map((t) => t.recordedAt.getTime());
    let from = near.length - 1;
    while (from > 0 && at[from]! - at[from - 1]! <= ONE_PAYMENT_MS) from -= 1;
    return near
      .slice(from)
      .map((t) => ({ ...t, excessMinor: Number(t.excessMinor) }))
      .filter((t) => !t.takenBack)
      .filter((t) => !['recovery_required', 'compensated'].includes(t.checkoutStatus ?? ''));
  }

  /**
   * What is still to pay of what a payment covered: of the share of a team fee it was for, else of
   * the fee, or of everything a registration or an installment plan has open.
   */
  private async leftToPay(
    trx: Trx,
    organizationId: string,
    paid: { obligationId: string | null; orderId: string | null; share: string | null },
    payerPersonId: string,
  ): Promise<{ minor: number; share?: 'your' | 'the'; ownShareId?: string }> {
    const obligation = paid.obligationId
      ? await this.facts.loadObligation(trx, organizationId, paid.obligationId)
      : undefined;
    if (obligation?.status === 'open') {
      const self = await this.scope.idsOf(organizationId, payerPersonId, trx);
      const share = await trx
        .selectFrom('contribution_requests')
        .select(['id', 'requested_person_id', 'amount_minor', 'created_at', 'status'])
        .where('organization_id', '=', organizationId)
        .where('obligation_id', '=', obligation.id)
        .where('status', 'in', ['requested', 'paid'])
        .where((eb) =>
          paid.share ? eb('id', '=', paid.share) : eb('requested_person_id', 'in', self),
        )
        .orderBy('created_at', 'desc')
        .executeTakeFirst();
      if (share) {
        return {
          minor: share.status === 'paid' ? 0 : await this.facts.leftOfShare(trx, obligation, share),
          ...(self.includes(share.requested_person_id)
            ? { share: 'your', ownShareId: share.id }
            : { share: 'the' }),
        };
      }
    }
    const { rows } = await sql<{ left_minor: string }>`
      select coalesce(sum(o.amount_minor - o.allocated_minor), 0) as left_minor
      from obligations o
      where o.organization_id = ${organizationId} and o.status = 'open'
        and (o.id = ${paid.obligationId}::uuid or o.order_id = ${paid.orderId}::uuid
          or o.id in (select other.obligation_id
            from installments mine join installments other on other.plan_id = mine.plan_id
            where mine.obligation_id = ${paid.obligationId}::uuid))
    `.execute(trx);
    return { minor: Number(rows[0]?.left_minor ?? 0) };
  }

  /**
   * What money was for, as the family knows it: the activity (never "Registration order"), the fee,
   * and in parentheses the team, or the person it is for when that is not the payer. A child whose
   * own fee was paid with nobody named as payer is named too: the notice goes to the parents.
   */
  async paidFor(
    trx: Trx,
    organizationId: string,
    paid: { obligationId: string | null; orderId: string | null },
    payerPersonId: string,
  ): Promise<PaidFor> {
    const items: { text: string; personId: string | null; team?: string }[] = [];
    if (paid.orderId) {
      const lines = await trx
        .selectFrom('order_lines')
        .select(['description as text', 'participant_person_id as personId'])
        .where('organization_id', '=', organizationId)
        .where('order_id', '=', paid.orderId)
        .where('line_kind', '=', 'registration')
        .orderBy('sequence')
        .execute();
      items.push(...lines);
    } else if (paid.obligationId) {
      const fee = await this.facts.loadObligation(trx, organizationId, paid.obligationId);
      const team = fee?.debtor_team_entry_id
        ? await this.teams.findTeamEntry(organizationId, fee.debtor_team_entry_id, trx)
        : null;
      if (fee) {
        items.push({ text: fee.description, personId: fee.debtor_person_id, team: team?.teamName });
      }
    }
    const self = await this.scope.idsOf(organizationId, payerPersonId, trx);
    const people = await this.persons.displayNames(
      organizationId,
      items.flatMap((i) => i.personId ?? []),
      trx,
    );
    const named = new Map(
      [...people].filter(([id, person]) => person.kind === 'child' || !self.includes(id)),
    );
    const words = items.map(({ text, personId, team }) => {
      const who = team ?? named.get(personId ?? '')?.givenName;
      return who && !text.includes(who) ? `${text} (${who})` : text;
    });
    return { text: listed([...new Set(words)]) || null, personIds: [...named.keys()] };
  }
}
