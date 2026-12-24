import { Inject, Injectable } from '@nestjs/common';
import type { DomainEvent, EventPayload } from '@sportspark/contracts';
import {
  APP_CONFIG,
  CLOCK,
  FacilityDirectory,
  type AppConfig,
  type Clock,
  type Trx,
} from '../../../kernel';
import { TEAM_ENTRY_QUERY_PORT, type TeamEntryQueryPort } from '../../competition';
import type { FinanceEvents } from '../finance.events';
import { financeSystem } from '../finance.shared';
import { FinanceCustomerScope } from './customer-scope';
import { FinanceNotices } from './finance-notices.service';
import { NOTHING_TO_PAY, amount, howToPay, localDateTime, moneyBack } from './notice-words';

type Charged = EventPayload<typeof FinanceEvents.obligationCreated>;
type Canceled = EventPayload<typeof FinanceEvents.obligationCanceled>;
type ShareClosed = EventPayload<typeof FinanceEvents.contributionRequestClosed>;
type TakenBack = EventPayload<typeof FinanceEvents.cashTenderReversed>;

/** What the desk calls each kind of money, in a customer's words. */
const PAID_BY = { cash: 'cash', check: 'check', external_terminal: 'card' } as const;

/**
 * What a team and a payer hear about money that staff handled (SPK-COMMS-002): a charge that was
 * recorded or canceled, a share that is no longer needed, and a desk payment that was taken back.
 * Composed like every finance notice (`FinanceNotices.compose`): protected, one per event, and it
 * says only what the recorded facts say when it is written.
 */
@Injectable()
export class DeskMoneyNotices {
  constructor(
    private readonly notices: FinanceNotices,
    private readonly scope: FinanceCustomerScope,
    private readonly facilities: FacilityDirectory,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teams: TeamEntryQueryPort,
  ) {}

  /**
   * finance.obligation_created → who has to pay it (SPK-PAY-003, SPK-PAY-004): a team fee or another
   * charge finance staff recorded, with the amount, until when, and how to pay. The obligation of a
   * checkout or an installment plan was agreed by the payer and says nothing here, and neither does
   * an opening balance brought over by an import (§5.4).
   */
  async charged(trx: Trx, event: DomainEvent<Charged>): Promise<void> {
    const obligation = await trx
      .selectFrom('obligations')
      .select([
        'description',
        'mode',
        'status',
        'source_kind',
        'created_by',
        'debtor_person_id',
        'responsible_payer_person_id',
      ])
      .where('organization_id', '=', event.organizationId)
      .where('id', '=', event.payload.obligationId)
      .executeTakeFirst();
    // Paid or canceled before the notice went out: nothing is owed, so nothing is said.
    if (obligation?.status !== 'open') return;
    if (obligation.source_kind !== 'team_fee' && obligation.source_kind !== 'manual') return;
    if ((obligation.created_by as { kind?: string }).kind === 'system') return;
    if (event.payload.debtorKind === 'team_entry') {
      await this.teamCharged(trx, event, obligation);
      return;
    }
    const payer = obligation.responsible_payer_person_id ?? obligation.debtor_person_id;
    if (!payer) return;
    const facility = await this.facilityOfTeam(trx, event.organizationId, null);
    await this.toPay(trx, event, {
      facility,
      subjectPersonIds: [payer],
      title: 'A payment is requested',
      owes: 'You owe',
      description: obligation.description,
    });
  }

  /**
   * finance.obligation_canceled → who had to pay it (SPK-PAY-004): staff canceled the fee, so it is
   * not asked for any more. What was paid is named only as still paid: returning it is a payment
   * notice of its own.
   */
  async chargeCanceled(trx: Trx, event: DomainEvent<Canceled>): Promise<void> {
    const { payload, organizationId } = event;
    const obligation = await trx
      .selectFrom('obligations')
      .select(['description', 'debtor_person_id', 'responsible_payer_person_id'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', payload.obligationId)
      .executeTakeFirst();
    if (!obligation) return;
    const captains =
      payload.debtorKind === 'team_entry'
        ? await this.teams.roleHolders(
            organizationId,
            payload.debtorId,
            ['captain'],
            this.clock.now(),
            trx,
          )
        : [];
    const payer = obligation.responsible_payer_person_id ?? obligation.debtor_person_id;
    const subjectPersonIds = [
      ...new Set([...captains.map((holder) => holder.personId), ...(payer ? [payer] : [])]),
    ];
    if (subjectPersonIds.length === 0) return;
    const rest = amount(payload.canceledMinor, payload.currency);
    await this.notices.compose(
      trx,
      financeSystem(organizationId, 'finance.notify_obligation_canceled'),
      event,
      {
        kind: 'payment_attention',
        subject: { type: 'obligation', id: payload.obligationId },
        audience: { subjectPersonIds },
        protected: true,
        title: 'A fee was canceled',
        body:
          payload.paidMinor > 0
            ? `The remaining ${rest} for ${obligation.description} does not have to be paid any more. ${amount(payload.paidMinor, payload.currency)} was paid before.`
            : `${rest} for ${obligation.description} does not have to be paid any more.`,
        detailsAfter: NOTHING_TO_PAY,
      },
    );
  }

  /** A team's charge → its captain and the responsible payer. */
  private async teamCharged(
    trx: Trx,
    event: DomainEvent<Charged>,
    obligation: {
      description: string;
      mode: string;
      responsible_payer_person_id: string | null;
    },
  ): Promise<void> {
    const organizationId = event.organizationId;
    const entry = await this.teams.findTeamEntry(organizationId, event.payload.debtorId, trx);
    if (!entry) return;
    const captains = await this.teams.roleHolders(
      organizationId,
      entry.id,
      ['captain'],
      this.clock.now(),
      trx,
    );
    const subjectPersonIds = [
      ...new Set([
        ...captains.map((holder) => holder.personId),
        ...(obligation.responsible_payer_person_id ? [obligation.responsible_payer_person_id] : []),
      ]),
    ];
    if (subjectPersonIds.length === 0) return;
    await this.toPay(trx, event, {
      facility: await this.facilityOfTeam(trx, organizationId, entry.divisionId),
      subjectPersonIds,
      title: 'Team fee to pay',
      owes: `${entry.teamName} owes`,
      description: obligation.description,
      after:
        obligation.mode === 'team_with_contributions'
          ? ' The captain can ask players for a share in the app.'
          : '',
    });
  }

  private async toPay(
    trx: Trx,
    event: DomainEvent<Charged>,
    notice: {
      facility: { id?: string; timezone: string } | undefined;
      subjectPersonIds: string[];
      title: string;
      owes: string;
      description: string;
      after?: string;
    },
  ): Promise<void> {
    const { payload } = event;
    const dueAt = new Date(payload.dueAt);
    const due =
      dueAt.getTime() <= this.clock.now().getTime()
        ? 'due now'
        : `due by ${localDateTime(dueAt, notice.facility?.timezone ?? null)}`;
    await this.notices.compose(
      trx,
      financeSystem(event.organizationId, 'finance.notify_obligation_created'),
      event,
      {
        kind: 'payment_attention',
        facilityId: notice.facility?.id,
        subject: { type: 'obligation', id: payload.obligationId },
        audience: { subjectPersonIds: notice.subjectPersonIds },
        protected: true,
        title: notice.title,
        body: `${notice.owes} ${amount(payload.amountMinor, payload.currency)} for ${notice.description}, ${due}. ${howToPay(this.config)}${notice.after ?? ''}`,
      },
    );
  }

  /** finance.contribution_request_closed → the player who was asked (SPK-PAY-004). */
  async shareNoLongerNeeded(trx: Trx, event: DomainEvent<ShareClosed>): Promise<void> {
    const organizationId = event.organizationId;
    const request = await trx
      .selectFrom('contribution_requests')
      .innerJoin('obligations', (join) =>
        join
          .onRef('obligations.organization_id', '=', 'contribution_requests.organization_id')
          .onRef('obligations.id', '=', 'contribution_requests.obligation_id'),
      )
      .select(['contribution_requests.status', 'obligations.description'])
      .where('contribution_requests.organization_id', '=', organizationId)
      .where('contribution_requests.id', '=', event.payload.contributionRequestId)
      .executeTakeFirst();
    // Asked for again before the notice went out: it is needed after all.
    if (request?.status !== 'canceled') return;
    const why =
      event.payload.reason === 'obligation_settled' ? 'the fee is paid' : 'the fee was canceled';
    await this.notices.compose(
      trx,
      financeSystem(organizationId, 'finance.notify_contribution_closed'),
      event,
      {
        kind: 'payment_attention',
        subject: { type: 'contribution_request', id: event.payload.contributionRequestId },
        audience: { subjectPersonIds: [event.payload.requestedPersonId] },
        protected: true,
        title: 'Your share is no longer needed',
        body: `You do not need to pay the ${amount(event.payload.amountMinor, event.payload.currency)} asked of you toward ${request.description}: ${why}.`,
        detailsAfter: NOTHING_TO_PAY,
      },
    );
  }

  /** What a checkout paid for, as the family knows it: the activity, never "Registration order". */
  private async orderInWords(
    trx: Trx,
    organizationId: string,
    orderId: string,
  ): Promise<string | null> {
    const lines = await trx
      .selectFrom('order_lines')
      .select('description')
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', orderId)
      .where('line_kind', '=', 'registration')
      .orderBy('sequence')
      .execute();
    const names = [...new Set(lines.map((line) => line.description))];
    return names.length > 1
      ? `your registration for ${names[0]} and ${names.length - 1} more`
      : (names[0] ?? null);
  }

  /**
   * finance.cash_tender_reversed → the payer (SPK-PAY-012, SPK-PAY-010): a payment recorded by
   * mistake no longer counts, a check came back unpaid, or money was handed back; and what is owed
   * again because of it. A registration the desk could not complete is told by
   * `checkoutCompensated`.
   */
  async deskMoneyTakenBack(trx: Trx, event: DomainEvent<TakenBack>): Promise<void> {
    const organizationId = event.organizationId;
    const { payload } = event;
    if (payload.kind === 'refund' && (await this.compensated(trx, organizationId, payload))) return;
    const reversal = await trx
      .selectFrom('cash_tender_reversals')
      .leftJoin('obligations', (join) =>
        join
          .onRef('obligations.organization_id', '=', 'cash_tender_reversals.organization_id')
          .on('obligations.id', '=', payload.obligationId),
      )
      .select([
        'cash_tender_reversals.facility_id',
        'cash_tender_reversals.reopened_minor',
        'obligations.description',
        'obligations.order_id',
        'obligations.status',
        'obligations.amount_minor',
        'obligations.allocated_minor',
      ])
      .where('cash_tender_reversals.organization_id', '=', organizationId)
      .where('cash_tender_reversals.id', '=', payload.reversalId)
      .executeTakeFirst();
    if (!reversal) return;
    const money = amount(payload.amountMinor, payload.currency);
    const named = reversal.order_id
      ? await this.orderInWords(trx, organizationId, reversal.order_id)
      : reversal.description;
    const what = named ? ` for ${named}` : '';
    const paidBy = PAID_BY[payload.tenderKind];
    const base = {
      kind: 'payment_attention' as const,
      facilityId: reversal.facility_id,
      audience: { subjectPersonIds: [payload.payerPersonId] },
      protected: true,
    };
    const actor = financeSystem(organizationId, 'finance.notify_desk_payment_reversed');
    const paid = this.subjectOf(payload);
    if (payload.kind === 'refund') {
      await this.notices.compose(trx, actor, event, {
        ...base,
        subject: paid,
        title: 'Your refund was made',
        body: `The front desk gave back ${money} of your ${paidBy} payment${what}.`,
        detailsAfter: moneyBack('made'),
      });
      return;
    }
    const share = await this.shareAskedAgain(trx, organizationId, payload);
    // What this payment had covered and nothing else has covered since.
    const owed =
      reversal.status === 'open'
        ? Math.min(
            reversal.reopened_minor,
            Number(reversal.amount_minor) - Number(reversal.allocated_minor),
          )
        : 0;
    const shareMinor = share ? Number(share.amount_minor) : 0;
    const again =
      share && owed <= shareMinor
        ? ` Your share of ${amount(shareMinor, payload.currency)} is asked for again. ${howToPay(this.config)}`
        : owed > 0
          ? // Who had paid more than a share of their own hears all that is open again.
            ` ${amount(owed, payload.currency)} is due again${share ? `, and your share of it is ${amount(shareMinor, payload.currency)}` : ''}. ${howToPay(this.config)}`
          : ' You owe nothing because of this.';
    await this.notices.compose(trx, actor, event, {
      ...base,
      subject: share ? { type: 'contribution_request', id: share.id } : paid,
      title: payload.kind === 'void' ? 'A payment was taken back' : 'Your check came back unpaid',
      body:
        payload.kind === 'void'
          ? `The front desk took back the ${paidBy} payment of ${money}${what}, so it no longer counts.${again} Ask the front desk if you did not expect this.`
          : `The bank returned your check of ${money}${what}, so it no longer counts.${again}`,
      ...(share || owed > 0 ? {} : { detailsAfter: NOTHING_TO_PAY }),
    });
  }

  /** What the payment was for: the record the notice opens. */
  private subjectOf(payload: TakenBack): { type: string; id: string } {
    if (payload.obligationId) return { type: 'obligation', id: payload.obligationId };
    if (payload.orderId) return { type: 'order', id: payload.orderId };
    return { type: 'cash_tender', id: payload.cashTenderId };
  }

  /** The payer's own share of a team fee that is open again because of this payment. */
  private async shareAskedAgain(
    trx: Trx,
    organizationId: string,
    payload: TakenBack,
  ): Promise<{ id: string; amount_minor: number } | undefined> {
    if (!payload.obligationId) return undefined;
    return trx
      .selectFrom('contribution_requests')
      .select(['id', 'amount_minor'])
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', payload.obligationId)
      .where('status', '=', 'requested')
      .where(
        'requested_person_id',
        'in',
        await this.scope.idsOf(organizationId, payload.payerPersonId, trx),
      )
      .executeTakeFirst();
  }

  /** Whether the refund ended a registration that could not be completed. */
  private async compensated(
    trx: Trx,
    organizationId: string,
    payload: TakenBack,
  ): Promise<boolean> {
    if (!payload.orderId) return false;
    const checkout = await trx
      .selectFrom('checkouts')
      .select('status')
      .where('organization_id', '=', organizationId)
      .where('order_id', '=', payload.orderId)
      .executeTakeFirst();
    return checkout?.status === 'compensated';
  }

  /**
   * Where a team plays, for the due date's own time: its division's facility, or the only one. With
   * several facilities in one zone the zone is still theirs, and no facility is named.
   */
  private async facilityOfTeam(trx: Trx, organizationId: string, divisionId: string | null) {
    const division = divisionId
      ? await this.teams.findDivision(organizationId, divisionId, trx)
      : null;
    if (division?.facilityId) {
      return (await this.facilities.describe(organizationId, [division.facilityId], trx)).get(
        division.facilityId,
      );
    }
    const all = await this.facilities.list(organizationId, {}, trx);
    if (all.length === 1) return all[0];
    const [zone, ...others] = new Set(all.map((f) => f.timezone));
    return zone && others.length === 0 ? { id: undefined, timezone: zone } : undefined;
  }
}
