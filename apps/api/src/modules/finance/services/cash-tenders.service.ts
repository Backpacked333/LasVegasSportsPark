import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CashTender,
  type ListCashTendersQuery,
  type Page,
  type Principal,
  type RecordCashTenderInput,
} from '@sportspark/contracts';
import { json, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  Outbox,
  UnitOfWork,
  unknownRecord,
  executorFor,
  listFacilityScope,
  snapshotActor,
  type Clock,
} from '../../../kernel';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import {
  afterKeysetDesc,
  decodeKeyset,
  iso,
  keysetAt,
  keysetPage,
  organizationOf,
  type CashTenderRow,
  type Reader,
} from '../finance.shared';
import { loadTenderFacts, tenderView, tenderViews, type TenderFacts } from './cash-tender-views';
import { FinanceCustomerScope } from './customer-scope';
import { DeskPaymentNotices } from './desk-payment-notices.service';
import { MoneyFacts, type ObligationRow } from './money-facts.service';
import { PaymentsService } from './payments.service';

/**
 * A recorded tender as other modules list it (FIN-02, for support's timeline SUP-03): what, how
 * much, where and when; never the evidence (§4.14: references and notes stay with finance).
 */
export interface CashTenderListItem {
  id: string;
  facilityId: string;
  tenderKind: CashTender['tenderKind'];
  payerPersonId: string;
  amountMinor: number;
  currency: string;
  obligationId: string | null;
  checkoutId: string | null;
  recordedByPersonId: string;
  recordedAt: string;
  status: CashTender['status'];
  reconciliationId: string | null;
}

/**
 * Cash and externally recorded tenders (SPK-PAY-012): only permitted desk and finance staff,
 * within their facility scope, with evidence (a reference at least), against an EXISTING
 * obligation that no provider charge is paying meanwhile and whose checkout is not still awaiting
 * its own payment (MoneyFacts.assertPayableOutsideCheckout). A tender is a receipt like any other
 * (allocation, visible excess, journal to `cash_on_hand`), is counted later in a desk count, and is
 * taken back only by CashTenderReversalsService. It never creates participation: registrations
 * paid in cash go through the checkout (quote, holds, capacity).
 */
@Injectable()
export class CashTendersService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly facts: MoneyFacts,
    private readonly scope: FinanceCustomerScope,
    private readonly payments: PaymentsService,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
    private readonly paymentNotices: DeskPaymentNotices,
  ) {}

  /**
   * GET /cash-tenders (SPK-PAY-012, FIN-02): the payments taken at the desk, newest first, by
   * balance, order, payer, or facility and day; with their references and what was taken back.
   * Desk and finance staff only: a payment's reference is never shown to a family (§4.14).
   */
  async list(principal: Principal, query: ListCashTendersQuery): Promise<Page<CashTender>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, FinanceActions.readTenders, {
      type: 'cash_tender',
      organizationId,
      facilityId: query.facilityId ?? null,
    });
    const cursor = decodeKeyset(query.cursor);
    let q = this.db
      .selectFrom('cash_tenders')
      .selectAll()
      .select(keysetAt('cash_tenders', 'recorded_at').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .orderBy('recorded_at', 'desc')
      .orderBy('id', 'desc')
      .limit(query.limit + 1);
    if (query.obligationId) q = q.where('obligation_id', '=', query.obligationId);
    if (query.orderId) {
      const orderId = query.orderId;
      q = q.where('id', 'in', (eb) =>
        eb
          .selectFrom('receipts')
          .select(sql<string>`cash_tender_id`.as('id'))
          .where('organization_id', '=', organizationId)
          .where('order_id', '=', orderId)
          .where('cash_tender_id', 'is not', null),
      );
    }
    if (query.payerPersonId) {
      q = q.where(
        'payer_person_id',
        'in',
        await this.scope.idsOf(organizationId, query.payerPersonId),
      );
    }
    if (query.facilityId) {
      q = q.where('facility_id', '=', query.facilityId);
    } else {
      // §4.3, §4.14: a role held at some facilities lists the payments taken there, as get() reads
      // them one by one.
      const scope = listFacilityScope(principal, FinanceActions.readTenders);
      if (scope) {
        if (scope.length === 0) return { items: [], nextCursor: null };
        q = q.where('facility_id', 'in', [...scope]);
      }
    }
    if (query.tenderKind) q = q.where('tender_kind', '=', query.tenderKind);
    if (query.from) q = q.where('recorded_at', '>=', new Date(query.from));
    if (query.to) q = q.where('recorded_at', '<', new Date(query.to));
    if (cursor) q = q.where(afterKeysetDesc('cash_tenders', cursor, 'recorded_at'));
    const page = keysetPage(await q.execute(), query.limit);
    return {
      items: await tenderViews(this.db, organizationId, page.rows),
      nextCursor: page.nextCursor,
    };
  }

  /** GET /cash-tenders/{id} */
  async get(principal: Principal, id: string): Promise<CashTender> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, FinanceActions.readTenders, {
      type: 'cash_tender',
      id,
      organizationId,
    });
    const row = await this.db
      .selectFrom('cash_tenders')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('cash tender');
    await this.authorization.require(principal, FinanceActions.readTenders, {
      type: 'cash_tender',
      id,
      organizationId,
      facilityId: row.facility_id,
    });
    const facts = await loadTenderFacts(this.db, organizationId, [row]);
    return tenderView(row, facts.get(id) as TenderFacts);
  }

  /**
   * The tenders paid by any of `personIds` (FIN-02, in-process for SUP-03): newest first on
   * (recorded_at desc, id desc), a keyset page. Reads through the given transaction or the root
   * database; the caller authorizes its own context first (this is a lookup, not an authorization).
   */
  async listForPersons(
    organizationId: string,
    personIds: readonly string[],
    page: { cursor?: string; limit: number },
    trx?: Reader,
  ): Promise<{ items: CashTenderListItem[]; nextCursor: string | null }> {
    if (personIds.length === 0) return { items: [], nextCursor: null };
    const cursor = decodeKeyset(page.cursor);
    let q = (trx ?? executorFor(this.db))
      .selectFrom('cash_tenders')
      .selectAll()
      .select(keysetAt('cash_tenders', 'recorded_at').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .where('payer_person_id', 'in', [...personIds])
      .orderBy('recorded_at', 'desc')
      .orderBy('id', 'desc')
      .limit(page.limit + 1);
    if (cursor) q = q.where(afterKeysetDesc('cash_tenders', cursor, 'recorded_at'));
    const result = keysetPage(await q.execute(), page.limit);
    return {
      items: result.rows.map((row) => ({
        id: row.id,
        facilityId: row.facility_id,
        tenderKind: row.tender_kind,
        payerPersonId: row.payer_person_id,
        amountMinor: row.amount_minor,
        currency: row.currency,
        obligationId: row.obligation_id,
        checkoutId: row.checkout_id,
        recordedByPersonId: row.recorded_by_person_id,
        recordedAt: iso(row.recorded_at),
        status: row.status,
        reconciliationId: row.reconciliation_id,
      })),
      nextCursor: result.nextCursor,
    };
  }

  async record(
    principal: Principal,
    input: RecordCashTenderInput,
    correlationId: string | null,
  ): Promise<CashTender> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, FinanceActions.recordTender, {
      type: 'cash_tender',
      organizationId,
      facilityId: input.facilityId,
    });
    if (!principal.personId)
      throw errors.accessDenied('A tender is recorded by a named staff member.');
    // What would be refused anyway (a mistyped amount, a payer nobody knows) is refused before the
    // family's page is touched; the transaction below decides it again under its locks.
    const payer = await this.payerOf(organizationId, input);
    // SPK-PAY-007: a family that opened a card page and now pays at the desk is not charged twice:
    // the page is closed first, and without the provider's answer no money is taken here.
    await this.payments.closeForAnotherPayment(
      organizationId,
      {
        obligationId: input.obligationId,
        contributionRequestId: input.contributionRequestId,
        shareOf: input.contributionRequestId ? [] : await this.scope.idsOf(organizationId, payer),
      },
      null,
      correlationId,
    );
    return this.uow.run(async ({ trx }) => {
      const obligation = await this.facts.loadObligation(
        trx,
        organizationId,
        input.obligationId,
        true,
      );
      if (!obligation) throw errors.notFound('obligation', input.obligationId);
      assertTenderOpen(obligation, input);
      // SPK-PAY-007 (MONEY-06), §4.11 (MONEY-01): no tender beside a provider charge still in
      // flight or unknown, and none into a checkout's order while that checkout awaits payment.
      await this.facts.assertPayableOutsideCheckout(trx, obligation, principal);
      const share = await this.askedShare(trx, organizationId, input, true);
      assertTenderFits(obligation, input);
      const payerPersonId = payerFor(obligation, input, share);
      await this.facts.assertShareNotBeingPaid(
        trx,
        obligation,
        { contributionRequestId: share?.id ?? null, payerPersonId },
        principal,
      );
      const id = newId();
      const now = this.clock.now();
      await trx
        .insertInto('cash_tenders')
        .values({
          id,
          organization_id: organizationId,
          facility_id: input.facilityId,
          tender_kind: input.tenderKind,
          payer_person_id: payerPersonId,
          amount_minor: input.amountMinor,
          currency: input.currency,
          obligation_id: obligation.id,
          contribution_request_id: share?.id ?? null,
          checkout_id: null,
          evidence: json(input.evidence),
          recorded_by: json(snapshotActor(principal)),
          recorded_by_person_id: principal.personId as string,
          recorded_at: now,
          reconciliation_id: null,
        })
        .execute()
        .catch(
          unknownRecord({
            cash_tenders_organization_id_payer_person_id_fkey: () =>
              errors.protectedNotFound('person'),
          }),
        );
      const recorded = await this.facts.recordReceipt(trx, {
        organizationId,
        sourceKind: 'cash_tender',
        cashTenderId: id,
        payerPersonId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        processorFeeMinor: 0,
        cashAccount: 'cash_on_hand',
        obligationId: obligation.id,
        orderId: obligation.order_id,
        receivedAt: now,
        contributionRequestId: share?.id ?? null,
        actor: principal,
        correlationId,
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.recordTender.id,
        targetType: 'cash_tender',
        targetId: id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          obligationId: obligation.id,
          amountMinor: input.amountMinor,
          tenderKind: input.tenderKind,
          excessMinor: recorded.receipt.excess_minor,
        },
      });
      await this.outbox.enqueue(trx, FinanceEvents.cashTenderRecorded, {
        organizationId,
        aggregateType: 'cash_tender',
        aggregateId: id,
        correlationId,
        payload: {
          organizationId,
          cashTenderId: id,
          facilityId: input.facilityId,
          amountMinor: input.amountMinor,
          currency: input.currency,
        },
      });
      await this.paymentNotices.announce(trx, organizationId, id, correlationId);
      const row = await trx
        .selectFrom('cash_tenders')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const facts = await loadTenderFacts(trx, organizationId, [row]);
      return tenderView(row as CashTenderRow, facts.get(id) as TenderFacts);
    });
  }

  /** Who pays, once everything the command names is known and the amount fits what is owed. */
  private async payerOf(organizationId: string, input: RecordCashTenderInput): Promise<string> {
    await this.facts.assertFacility(this.db, organizationId, input.facilityId);
    const obligation = await this.facts.loadObligation(this.db, organizationId, input.obligationId);
    if (!obligation) throw errors.notFound('obligation', input.obligationId);
    assertTenderFits(obligation, input);
    const share = await this.askedShare(this.db, organizationId, input);
    const payer = payerFor(obligation, input, share);
    if (!(await this.persons.findPerson(organizationId, payer))) {
      throw errors.protectedNotFound('person');
    }
    return payer;
  }

  /** The share of a team fee the money is named for: asked for on this fee and still open. */
  private async askedShare(
    db: Reader,
    organizationId: string,
    input: RecordCashTenderInput,
    forUpdate = false,
  ): Promise<{ id: string; requested_person_id: string } | undefined> {
    if (!input.contributionRequestId) return undefined;
    let q = db
      .selectFrom('contribution_requests')
      .select(['id', 'requested_person_id', 'status'])
      .where('organization_id', '=', organizationId)
      .where('obligation_id', '=', input.obligationId)
      .where('id', '=', input.contributionRequestId);
    if (forUpdate) q = q.forUpdate();
    const share = await q.executeTakeFirst();
    if (!share) {
      throw errors.validation('That share was not asked for on this fee.', {
        field: 'contributionRequestId',
      });
    }
    if (share.status !== 'requested') {
      throw errors.resourceConflict('That share is already paid or no longer asked for.', {
        code: 'CONTRIBUTION_NOT_OPEN',
        status: share.status,
      });
    }
    return share;
  }
}

/** Who pays a fee when the desk names nobody; a team fee may have no one. */
function defaultPayer(obligation: ObligationRow): string | null {
  return obligation.debtor_person_id ?? obligation.responsible_payer_person_id;
}

function payerFor(
  obligation: ObligationRow,
  input: RecordCashTenderInput,
  share: { requested_person_id: string } | undefined,
): string {
  const payer = input.payerPersonId ?? share?.requested_person_id ?? defaultPayer(obligation);
  if (!payer) throw errors.validation('payerPersonId is required for a team obligation.');
  return payer;
}

function assertTenderOpen(obligation: ObligationRow, input: RecordCashTenderInput): void {
  if (obligation.status !== 'open') {
    throw errors.invalidTransition('Obligation', obligation.status, 'record_tender');
  }
  if (obligation.currency !== input.currency) {
    throw errors.validation('The tender currency differs from the obligation.', {
      obligationCurrency: obligation.currency,
    });
  }
}

/**
 * SPK-PAY-005: more than is owed is most often a typing mistake at the desk, so it is refused until
 * the person taking the money says the extra was really taken.
 */
function assertTenderFits(obligation: ObligationRow, input: RecordCashTenderInput): void {
  assertTenderOpen(obligation, input);
  const remainingMinor = obligation.amount_minor - obligation.allocated_minor;
  if (input.amountMinor > remainingMinor && !input.acceptExcess) {
    throw errors.resourceConflict('This is more than is still owed.', {
      code: 'TENDER_EXCEEDS_BALANCE',
      remainingMinor,
      excessMinor: input.amountMinor - remainingMinor,
      currency: obligation.currency,
    });
  }
}
