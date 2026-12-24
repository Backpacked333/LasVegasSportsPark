import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CreateSettlementReconciliationInput,
  type DrawerCountKind,
  type LedgerBalance,
  type Principal,
  type ReconciliationReport,
  type ReconciliationReportQuery,
  type SettlementReconciliation,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  OperationalExceptions,
  Outbox,
  UnitOfWork,
  unknownRecord,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import {
  POS_LATE_CAPTURE_PURPOSE,
  isoOrNull,
  organizationOf,
  resolveSettledExceptions,
  toSettlement,
  type Reader,
} from '../finance.shared';
import { LedgerService } from '../ledger/ledger.service';

const zero = sql<number>`0`;
/** A payment's fee when it was known with its capture; a later one is counted on its own day. */
const feeWithCapture = sql<number>`case when exists (
  select 1 from payment_processor_fees f where f.payment_attempt_id = payment_attempts.id
) then 0 else payment_attempts.processor_fee_minor end`;

const TENDER_KINDS = ['cash', 'check', 'external_terminal'] as const;

/** What a desk count compares: the open payments of its period, and the money taken back. */
interface DrawerExpectation {
  kinds: DrawerCountKind[];
  tenderIds: string[];
  /** Money handed back (or mistakes corrected) on the counted day itself. */
  ownDayReversalIds: string[];
}

type CountedBefore = NonNullable<SettlementReconciliation['countedBefore']>;

/**
 * Reconciliation (SPK-PAY-010/011, §4.11 step 10). A settlement reconciliation compares what the
 * subledger expects — provider receipts and point-of-sale card captures minus processor fees minus
 * settled refunds minus what disputes took — with what the processor reports. A desk count (`cash_drawer`) compares cash,
 * checks and card-terminal slips each with what was taken at the desk less what was taken back or
 * handed back; the kinds are never netted (§4.11 step 10). Any difference is a discrepancy with an
 * owned exception. A desk count holds its payments only when it matches or its difference was
 * accepted with a reason; otherwise the next count of the same period supersedes it and expects
 * all of them again (0689). Days whose payments are all held already are not counted twice: the
 * answer says when and by whom they were counted. The report keeps orders, obligations, receipts,
 * refunds, credits, processor fees, disputes, settlements and cash apart: payment volume is not
 * revenue, and balances are always computed from the append-only journal.
 */
@Injectable()
export class ReconciliationService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly ledger: LedgerService,
  ) {}

  private async require(
    principal: Principal,
    organizationId: string,
    facilityId?: string | null,
  ): Promise<void> {
    await this.authorization.require(principal, FinanceActions.reconcile, {
      type: 'settlement_reconciliation',
      organizationId,
      facilityId: facilityId ?? null,
    });
  }

  async create(
    principal: Principal,
    input: CreateSettlementReconciliationInput,
    correlationId: string | null,
  ): Promise<SettlementReconciliation> {
    const organizationId = organizationOf(principal);
    await this.require(principal, organizationId, input.facilityId);
    const from = new Date(input.periodStart);
    const to = new Date(input.periodEnd);
    try {
      return await this.uow.run(async ({ trx }) => {
        const id = newId();
        const now = this.clock.now();
        let expected: number;
        let reported: number;
        let breakdown: Record<string, unknown>;
        let drawer: DrawerExpectation | null = null;
        let supersedes: { id: string } | undefined;
        let countedBefore: CountedBefore | null = null;
        if (input.kind === 'processor_settlement') {
          const computed = await this.processorExpectation(
            trx,
            organizationId,
            input.provider as string,
            input.currency,
            from,
            to,
          );
          expected = computed.expected;
          reported = input.reportedMinor as number;
          breakdown = computed.breakdown;
        } else {
          const facilityId = input.facilityId as string;
          drawer = await this.drawerExpectation(
            trx,
            organizationId,
            facilityId,
            input.currency,
            from,
            to,
            input.counted as Record<DrawerCountKind['tenderKind'], number>,
          );
          countedBefore = await this.countedBefore(
            trx,
            organizationId,
            facilityId,
            input.currency,
            from,
            to,
          );
          // Counting the same days twice finds no money too much: it was counted, and by whom is
          // known. Money that belongs to no payment can still be accepted with a reason.
          if (
            countedBefore &&
            !input.acceptDifference &&
            drawer.tenderIds.length === 0 &&
            drawer.ownDayReversalIds.length === 0 &&
            drawer.kinds.some((k) => k.countedMinor !== 0)
          ) {
            throw errors.resourceConflict(
              'These days were counted before, and nothing was taken at the desk since.',
              { code: 'DESK_ALREADY_COUNTED', ...countedBefore },
            );
          }
          expected = drawer.kinds.reduce((acc, k) => acc + k.expectedMinor, 0);
          reported = drawer.kinds.reduce((acc, k) => acc + k.countedMinor, 0);
          breakdown = {
            kinds: drawer.kinds,
            tenderCount: drawer.tenderIds.length,
            tenderIds: drawer.tenderIds,
            takenBackIds: drawer.ownDayReversalIds,
          };
          supersedes = await this.openCount(
            trx,
            organizationId,
            facilityId,
            input.currency,
            from,
            to,
          );
        }
        const difference = reported - expected;
        const matches = drawer
          ? drawer.kinds.every((k) => k.differenceMinor === 0)
          : difference === 0;
        const status = matches ? 'balanced' : 'discrepancy';
        const acceptedReason = !matches && input.acceptDifference ? (input.reason ?? null) : null;
        await trx
          .insertInto('settlement_reconciliations')
          .values({
            id,
            organization_id: organizationId,
            kind: input.kind,
            provider: input.kind === 'processor_settlement' ? (input.provider ?? null) : null,
            facility_id: input.kind === 'cash_drawer' ? (input.facilityId ?? null) : null,
            period_start: from,
            period_end: to,
            currency: input.currency,
            expected_minor: expected,
            reported_minor: reported,
            difference_minor: difference,
            breakdown: json(breakdown),
            status,
            external_reference: input.externalReference ?? null,
            notes: input.notes ?? null,
            supersedes_id: supersedes?.id ?? null,
            accepted_reason: acceptedReason,
            performed_by: json(snapshotActor(principal)),
            performed_by_person_id: principal.personId,
            performed_at: now,
          })
          .execute()
          .catch(
            unknownRecord({
              settlement_reconciliations_organization_id_facility_id_fkey: () =>
                errors.notFound('facility', input.facilityId),
            }),
          );
        if (drawer && (matches || acceptedReason)) {
          await this.holdCounted(trx, organizationId, id, drawer);
        }
        if (supersedes) {
          await resolveSettledExceptions(this.exceptions, trx, {
            organizationId,
            categories: ['finance.settlement_discrepancy'],
            affectedType: 'settlement_reconciliation',
            affectedId: supersedes.id,
            actorLabel: 'finance.reconciliation',
            reason: 'Counted again.',
            resolution: { outcome: 'counted_again', reconciliationId: id },
            correlationId,
          });
        }
        if (status === 'discrepancy') {
          await this.exceptions.raise(trx, {
            organizationId,
            facilityId: input.kind === 'cash_drawer' ? (input.facilityId ?? null) : null,
            category: 'finance.settlement_discrepancy',
            severity: 'high',
            title:
              input.kind === 'cash_drawer'
                ? 'The desk count does not match the payments taken'
                : 'The processor settlement does not match the ledger',
            affectedType: 'settlement_reconciliation',
            affectedId: id,
            ownerQueue: 'finance_operator',
            dedupeKey: `settlement:${id}`,
            details: {
              expectedMinor: expected,
              reportedMinor: reported,
              differenceMinor: difference,
              ...(drawer ? { kinds: drawer.kinds, acceptedReason } : {}),
            },
          });
        }
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: FinanceActions.reconcile.id,
          targetType: 'settlement_reconciliation',
          targetId: id,
          afterRevision: 1,
          reason: input.reason ?? null,
          correlationId,
          details: {
            kind: input.kind,
            expectedMinor: expected,
            reportedMinor: reported,
            supersedesId: supersedes?.id ?? null,
            acceptedReason,
          },
        });
        await this.outbox.enqueue(trx, FinanceEvents.settlementReconciled, {
          organizationId,
          aggregateType: 'settlement_reconciliation',
          aggregateId: id,
          correlationId,
          payload: {
            organizationId,
            reconciliationId: id,
            kind: input.kind,
            status,
            differenceMinor: difference,
          },
        });
        const row = await trx
          .selectFrom('settlement_reconciliations')
          .selectAll()
          .where('id', '=', id)
          .executeTakeFirstOrThrow();
        return drawer ? { ...toSettlement(row), countedBefore } : toSettlement(row);
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        // A processor settlement reported twice, or two counts of one drawer at the same moment.
        throw errors.resourceConflict(
          input.kind === 'cash_drawer'
            ? 'This desk was counted at the same moment by someone else; look at that count first.'
            : 'This settlement was already reconciled.',
          { code: 'SETTLEMENT_ALREADY_RECONCILED' },
        );
      }
      throw error;
    }
  }

  /**
   * SPK-PAY-011: by kind, the payments taken in the period that no count holds yet (locked, so two
   * counts never hold the same one), less the ones recorded by mistake or returned, less the money
   * handed back over this desk in the period. A check the complex wrote, and a payment already
   * counted, do not change what is in the drawer (0688 `drawer_effect`).
   */
  private async drawerExpectation(
    trx: Trx,
    organizationId: string,
    facilityId: string,
    currency: string,
    from: Date,
    to: Date,
    counted: Record<DrawerCountKind['tenderKind'], number>,
  ): Promise<DrawerExpectation> {
    const tenders = await trx
      .selectFrom('cash_tenders')
      .select(['id', 'tender_kind', 'amount_minor'])
      .where('organization_id', '=', organizationId)
      .where('facility_id', '=', facilityId)
      .where('currency', '=', currency)
      .where('status', '=', 'recorded')
      .where('recorded_at', '>=', from)
      .where('recorded_at', '<', to)
      .orderBy('id')
      .forUpdate()
      .execute();
    const tenderIds = tenders.map((t) => t.id);
    const withTender =
      tenderIds.length === 0
        ? []
        : await trx
            .selectFrom('cash_tender_reversals')
            .select(['cash_tender_id', 'amount_minor'])
            .where('organization_id', '=', organizationId)
            .where('cash_tender_id', 'in', tenderIds)
            .where('drawer_effect', '=', 'with_tender')
            .execute();
    const ownDay = await trx
      .selectFrom('cash_tender_reversals as r')
      .innerJoin('cash_tenders as t', (join) =>
        join
          .onRef('t.organization_id', '=', 'r.organization_id')
          .onRef('t.id', '=', 'r.cash_tender_id'),
      )
      .leftJoin('drawer_count_reversals as c', 'c.cash_tender_reversal_id', 'r.id')
      .select(['r.id', 'r.amount_minor', 't.tender_kind'])
      .where('r.organization_id', '=', organizationId)
      .where('r.facility_id', '=', facilityId)
      .where('r.currency', '=', currency)
      .where('r.drawer_effect', '=', 'own_day')
      .where('r.reversed_at', '>=', from)
      .where('r.reversed_at', '<', to)
      .where('c.cash_tender_reversal_id', 'is', null)
      .orderBy('r.id')
      .execute();
    const sum = (rows: ReadonlyArray<{ amount_minor: number }>): number =>
      rows.reduce((acc, row) => acc + Number(row.amount_minor), 0);
    const kinds = TENDER_KINDS.map((tenderKind): DrawerCountKind => {
      const own = tenders.filter((t) => t.tender_kind === tenderKind);
      const ids = new Set(own.map((t) => t.id));
      const takenBackMinor =
        sum(withTender.filter((r) => ids.has(r.cash_tender_id))) +
        sum(ownDay.filter((r) => r.tender_kind === tenderKind));
      const expectedMinor = sum(own) - takenBackMinor;
      return {
        tenderKind,
        tenderCount: own.length,
        expectedMinor,
        takenBackMinor,
        countedMinor: counted[tenderKind],
        differenceMinor: counted[tenderKind] - expectedMinor,
      };
    });
    return { kinds, tenderIds, ownDayReversalIds: ownDay.map((r) => r.id) };
  }

  /** The last count that holds payments taken, or money handed back, in this period. */
  private async countedBefore(
    trx: Trx,
    organizationId: string,
    facilityId: string,
    currency: string,
    from: Date,
    to: Date,
  ): Promise<CountedBefore | null> {
    const row = await trx
      .selectFrom('settlement_reconciliations as c')
      .select(['c.performed_at', 'c.performed_by_person_id'])
      .where('c.organization_id', '=', organizationId)
      .where('c.kind', '=', 'cash_drawer')
      .where('c.facility_id', '=', facilityId)
      .where('c.currency', '=', currency)
      .where((eb) =>
        eb.or([
          eb.exists(
            eb
              .selectFrom('cash_tenders as t')
              .select('t.id')
              .whereRef('t.organization_id', '=', 'c.organization_id')
              .whereRef('t.reconciliation_id', '=', 'c.id')
              .where('t.recorded_at', '>=', from)
              .where('t.recorded_at', '<', to),
          ),
          eb.exists(
            eb
              .selectFrom('drawer_count_reversals as d')
              .innerJoin('cash_tender_reversals as r', 'r.id', 'd.cash_tender_reversal_id')
              .select('r.id')
              .whereRef('d.organization_id', '=', 'c.organization_id')
              .whereRef('d.reconciliation_id', '=', 'c.id')
              .where('r.reversed_at', '>=', from)
              .where('r.reversed_at', '<', to),
          ),
        ]),
      )
      .orderBy('c.performed_at', 'desc')
      .orderBy('c.id', 'desc')
      .executeTakeFirst();
    return row
      ? { countedAt: row.performed_at.toISOString(), countedByPersonId: row.performed_by_person_id }
      : null;
  }

  /**
   * The count this one does again: the latest count of the same desk whose period overlaps, that
   * did not match, was not accepted, holds nothing and was not counted again yet.
   */
  private openCount(
    trx: Trx,
    organizationId: string,
    facilityId: string,
    currency: string,
    from: Date,
    to: Date,
  ): Promise<{ id: string } | undefined> {
    return trx
      .selectFrom('settlement_reconciliations as c')
      .select('c.id')
      .where('c.organization_id', '=', organizationId)
      .where('c.kind', '=', 'cash_drawer')
      .where('c.facility_id', '=', facilityId)
      .where('c.currency', '=', currency)
      .where('c.status', '=', 'discrepancy')
      .where('c.accepted_reason', 'is', null)
      .where('c.period_start', '<', to)
      .where('c.period_end', '>', from)
      .where((eb) =>
        eb.and([
          eb.not(
            eb.exists(
              eb
                .selectFrom('settlement_reconciliations as again')
                .select('again.id')
                .whereRef('again.organization_id', '=', 'c.organization_id')
                .whereRef('again.supersedes_id', '=', 'c.id'),
            ),
          ),
          // A count made before counts were kept by kind holds its payments already.
          eb.not(
            eb.exists(
              eb
                .selectFrom('cash_tenders')
                .select('cash_tenders.id')
                .whereRef('cash_tenders.organization_id', '=', 'c.organization_id')
                .whereRef('cash_tenders.reconciliation_id', '=', 'c.id'),
            ),
          ),
        ]),
      )
      .orderBy('c.performed_at', 'desc')
      .orderBy('c.id', 'desc')
      .executeTakeFirst();
  }

  private async holdCounted(
    trx: Trx,
    organizationId: string,
    reconciliationId: string,
    drawer: DrawerExpectation,
  ): Promise<void> {
    if (drawer.tenderIds.length > 0) {
      await trx
        .updateTable('cash_tenders')
        .set((eb) => ({
          status: 'reconciled',
          reconciliation_id: reconciliationId,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', 'in', drawer.tenderIds)
        .execute();
    }
    if (drawer.ownDayReversalIds.length > 0) {
      await trx
        .insertInto('drawer_count_reversals')
        .values(
          drawer.ownDayReversalIds.map((id) => ({
            cash_tender_reversal_id: id,
            organization_id: organizationId,
            reconciliation_id: reconciliationId,
          })),
        )
        .execute();
    }
  }

  /** The desk money of a period by kind of tender: taken, taken back, and in no count yet. */
  private async deskMoney(
    organizationId: string,
    currency: string,
    from: Date,
    to: Date,
  ): Promise<NonNullable<ReconciliationReport['cash']['kinds']>> {
    const taken = await this.db
      .selectFrom('cash_tenders')
      .select((eb) => [
        'tender_kind',
        eb.fn.sum<number>('amount_minor').as('recorded'),
        eb.fn
          .sum<number>(sql`case when status = 'recorded' then amount_minor else 0 end`)
          .as('open'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('recorded_at', '>=', from)
      .where('recorded_at', '<', to)
      .groupBy('tender_kind')
      .execute();
    const reversals = this.db
      .selectFrom('cash_tender_reversals as r')
      .innerJoin('cash_tenders as t', (join) =>
        join
          .onRef('t.organization_id', '=', 'r.organization_id')
          .onRef('t.id', '=', 'r.cash_tender_id'),
      )
      .leftJoin('drawer_count_reversals as c', 'c.cash_tender_reversal_id', 'r.id')
      .select((eb) => ['t.tender_kind', eb.fn.sum<number>('r.amount_minor').as('total')])
      .where('r.organization_id', '=', organizationId)
      .where('r.currency', '=', currency)
      .groupBy('t.tender_kind');
    const back = await reversals
      .where('r.reversed_at', '>=', from)
      .where('r.reversed_at', '<', to)
      .execute();
    const openBack = await reversals
      .where((eb) =>
        eb.or([
          eb.and([
            eb('r.drawer_effect', '=', 'with_tender'),
            eb('t.status', '=', 'recorded'),
            eb('t.recorded_at', '>=', from),
            eb('t.recorded_at', '<', to),
          ]),
          eb.and([
            eb('r.drawer_effect', '=', 'own_day'),
            eb('c.cash_tender_reversal_id', 'is', null),
            eb('r.reversed_at', '>=', from),
            eb('r.reversed_at', '<', to),
          ]),
        ]),
      )
      .execute();
    const of = (
      rows: ReadonlyArray<{ tender_kind: string; total: number }>,
      kind: string,
    ): number => Number(rows.find((r) => r.tender_kind === kind)?.total ?? 0);
    return TENDER_KINDS.map((tenderKind) => {
      const row = taken.find((t) => t.tender_kind === tenderKind);
      return {
        tenderKind,
        recordedMinor: Number(row?.recorded ?? 0),
        takenBackMinor: of(back, tenderKind),
        unreconciledMinor: Number(row?.open ?? 0) - of(openBack, tenderKind),
      };
    });
  }

  private async processorExpectation(
    db: Reader | Trx,
    organizationId: string,
    provider: string,
    currency: string,
    from: Date,
    to: Date,
  ): Promise<{ expected: number; breakdown: Record<string, unknown> }> {
    const receipts = await db
      .selectFrom('receipts')
      .innerJoin('payment_attempts', 'payment_attempts.id', 'receipts.payment_attempt_id')
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<number>('receipts.amount_minor'), zero).as('gross'),
        eb.fn.coalesce(eb.fn.sum<number>('receipts.processor_fee_minor'), zero).as('fees'),
        eb.fn.countAll<number>().as('count'),
      ])
      .where('receipts.organization_id', '=', organizationId)
      .where('payment_attempts.provider', '=', provider)
      .where('receipts.currency', '=', currency)
      .where('receipts.received_at', '>=', from)
      .where('receipts.received_at', '<', to)
      .executeTakeFirst();
    const refunds = await db
      .selectFrom('refund_attempts')
      .select((eb) => [eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), zero).as('refunded')])
      .where('organization_id', '=', organizationId)
      .where('provider', '=', provider)
      .where('currency', '=', currency)
      .where('status', '=', 'succeeded')
      .where('resolved_at', '>=', from)
      .where('resolved_at', '<', to)
      .executeTakeFirst();
    // R4-PROVIDER-OUTCOMES-02: a refund the provider reported failed after success came back to
    // the processor balance when its reversal was booked (the ledger's reversing journal).
    const reversedRefunds = await db
      .selectFrom('refund_attempts')
      .select((eb) => [eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), zero).as('reversed')])
      .where('organization_id', '=', organizationId)
      .where('provider', '=', provider)
      .where('currency', '=', currency)
      .where('status', '=', 'succeeded')
      .where('reversed_at', '>=', from)
      .where('reversed_at', '<', to)
      .executeTakeFirst();
    // MONEY-03: point-of-sale card captures go to the processor without a receipt.
    const pos = await this.posCardMoney(db, organizationId, currency, from, to, provider);
    // SPK-PAY-011: a fee named after the payment, and what disputes took and gave back, move the
    // processor's balance on the day they were recorded.
    const lateFees = await this.lateFees(db, organizationId, currency, from, to, provider);
    const disputes = await this.disputeMoney(db, organizationId, currency, from, to, provider);
    const receiptGross = Number(receipts?.gross ?? 0);
    const receiptFees = Number(receipts?.fees ?? 0);
    const gross = receiptGross + pos.grossMinor;
    const fees = receiptFees + pos.feesMinor + lateFees;
    const refunded = Number(refunds?.refunded ?? 0) - Number(reversedRefunds?.reversed ?? 0);
    return {
      expected: gross - fees - refunded - disputes.takenMinor - disputes.feesMinor,
      breakdown: {
        receiptsMinor: receiptGross,
        receiptCount: Number(receipts?.count ?? 0),
        posCardMinor: pos.grossMinor,
        posCardCount: pos.count,
        processorFeesMinor: fees,
        refundsMinor: refunded,
        disputesMinor: disputes.takenMinor,
        disputeFeesMinor: disputes.feesMinor,
      },
    };
  }

  /** SPK-PAY-011: fees the processor named after the capture, by when they were recorded. */
  private async lateFees(
    db: Reader | Trx,
    organizationId: string,
    currency: string,
    from: Date,
    to: Date,
    provider?: string,
  ): Promise<number> {
    let q = db
      .selectFrom('payment_processor_fees')
      .innerJoin('payment_attempts', (join) =>
        join
          .onRef('payment_attempts.id', '=', 'payment_processor_fees.payment_attempt_id')
          .onRef('payment_attempts.organization_id', '=', 'payment_processor_fees.organization_id'),
      )
      .select((eb) =>
        eb.fn.coalesce(eb.fn.sum<number>('payment_processor_fees.amount_minor'), zero).as('fees'),
      )
      .where('payment_processor_fees.organization_id', '=', organizationId)
      .where('payment_processor_fees.currency', '=', currency)
      .where('payment_processor_fees.recorded_at', '>=', from)
      .where('payment_processor_fees.recorded_at', '<', to);
    if (provider) q = q.where('payment_attempts.provider', '=', provider);
    return Number((await q.executeTakeFirst())?.fees ?? 0);
  }

  /**
   * SPK-PAY-011: what disputes moved in a period, by when it was recorded: taken from the
   * processor's balance (less what was given back), their fees, and what lost ones cost.
   */
  private async disputeMoney(
    db: Reader | Trx,
    organizationId: string,
    currency: string,
    from: Date | null,
    to: Date | null,
    provider?: string,
  ): Promise<{ takenMinor: number; feesMinor: number; lostMinor: number }> {
    let q = db
      .selectFrom('payment_dispute_movements')
      .select((eb) => [
        'kind',
        eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), zero).as('amount'),
        eb.fn.coalesce(eb.fn.sum<number>('fee_minor'), zero).as('fees'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .groupBy('kind');
    if (from) q = q.where('recorded_at', '>=', from);
    if (to) q = q.where('recorded_at', '<', to);
    if (provider) q = q.where('provider', '=', provider);
    const rows = await q.execute();
    const moved = rows.find((r) => r.kind === 'provider');
    return {
      takenMinor: 0 - Number(moved?.amount ?? 0),
      feesMinor: Number(moved?.fees ?? 0),
      lostMinor: Number(rows.find((r) => r.kind === 'loss')?.amount ?? 0),
    };
  }

  /** The disputes of the report: opened in the period, and what stands undecided now. */
  private async disputeFigures(
    organizationId: string,
    currency: string,
    from: Date,
    to: Date,
  ): Promise<ReconciliationReport['disputes']> {
    const counts = await this.db
      .selectFrom('payment_disputes')
      .select((eb) => [
        eb.fn
          .countAll<number>()
          .filterWhere('opened_at', '>=', from)
          .filterWhere('opened_at', '<', to)
          .as('opened'),
        eb.fn.countAll<number>().filterWhere('resolved_at', 'is', null).as('open'),
        eb.fn
          .min<Date | null>('reply_by')
          .filterWhere('status', 'in', ['inquiry', 'needs_response'])
          .as('reply_by'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .executeTakeFirst();
    const period = await this.disputeMoney(this.db, organizationId, currency, from, to);
    const ever = await this.disputeMoney(this.db, organizationId, currency, null, null);
    return {
      count: Number(counts?.opened ?? 0),
      openCount: Number(counts?.open ?? 0),
      withheldMinor: ever.takenMinor - ever.lostMinor,
      lostMinor: period.lostMinor,
      feesMinor: period.feesMinor,
      nextReplyBy: isoOrNull(counts?.reply_by ?? null),
    };
  }

  /**
   * MONEY-03 (SPK-PAY-011): point-of-sale card money the processor captured in a period, which no
   * receipt records: settled card tenders (by when they settled) and captures reported after their
   * tender failed (by when their journal was posted, MONEY-05), with their processor fees; for one
   * provider, or every provider when none is named.
   */
  private async posCardMoney(
    db: Reader | Trx,
    organizationId: string,
    currency: string,
    from: Date,
    to: Date,
    provider?: string,
  ): Promise<{ grossMinor: number; feesMinor: number; count: number }> {
    let settled = db
      .selectFrom('pos_tenders')
      .innerJoin('payment_attempts', (join) =>
        join
          .onRef('payment_attempts.id', '=', 'pos_tenders.payment_attempt_id')
          .onRef('payment_attempts.organization_id', '=', 'pos_tenders.organization_id'),
      )
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<number>('pos_tenders.amount_minor'), zero).as('gross'),
        eb.fn.coalesce(eb.fn.sum<number>(feeWithCapture), zero).as('fees'),
        eb.fn.countAll<number>().as('count'),
      ])
      .where('pos_tenders.organization_id', '=', organizationId)
      .where('pos_tenders.kind', '=', 'card')
      .where('pos_tenders.status', '=', 'settled')
      .where('pos_tenders.currency', '=', currency)
      .where('pos_tenders.settled_at', '>=', from)
      .where('pos_tenders.settled_at', '<', to);
    if (provider) settled = settled.where('payment_attempts.provider', '=', provider);
    let late = db
      .selectFrom('journals')
      .innerJoin('payment_attempts', (join) =>
        join
          .onRef('payment_attempts.id', '=', 'journals.source_id')
          .onRef('payment_attempts.organization_id', '=', 'journals.organization_id'),
      )
      .select((eb) => [
        eb.fn.coalesce(eb.fn.sum<number>('payment_attempts.amount_minor'), zero).as('gross'),
        eb.fn.coalesce(eb.fn.sum<number>(feeWithCapture), zero).as('fees'),
        eb.fn.countAll<number>().as('count'),
      ])
      .where('journals.organization_id', '=', organizationId)
      .where('journals.source_type', '=', 'payment_attempt')
      .where('journals.purpose', '=', POS_LATE_CAPTURE_PURPOSE)
      .where('journals.currency', '=', currency)
      .where('journals.posted_at', '>=', from)
      .where('journals.posted_at', '<', to);
    if (provider) late = late.where('payment_attempts.provider', '=', provider);
    const [a, b] = [await settled.executeTakeFirst(), await late.executeTakeFirst()];
    return {
      grossMinor: Number(a?.gross ?? 0) + Number(b?.gross ?? 0),
      feesMinor: Number(a?.fees ?? 0) + Number(b?.fees ?? 0),
      count: Number(a?.count ?? 0) + Number(b?.count ?? 0),
    };
  }

  async ledgerBalances(principal: Principal, currency: string): Promise<LedgerBalance[]> {
    const organizationId = organizationOf(principal);
    await this.require(principal, organizationId);
    return this.ledger.balances(this.db, organizationId, currency);
  }

  async report(
    principal: Principal,
    query: ReconciliationReportQuery,
  ): Promise<ReconciliationReport> {
    const organizationId = organizationOf(principal);
    await this.require(principal, organizationId);
    const from = new Date(query.from);
    const to = new Date(query.to);
    if (to <= from) throw errors.validation('`to` must be after `from`.');
    const currency = query.currency;
    const db = this.db;
    const orders = await db
      .selectFrom('orders')
      .select((eb) => [
        eb.fn.countAll<number>().as('count'),
        eb.fn
          .coalesce(
            eb.fn.sum<number>(sql`case when paid_at is not null then total_minor else 0 end`),
            zero,
          )
          .as('total'),
        eb.fn.count<number>('paid_at').as('paid'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      // Orders whose payment or cancellation fact falls in the window (application-clock facts).
      .where((eb) =>
        eb.or([
          eb.and([eb('paid_at', '>=', from), eb('paid_at', '<', to)]),
          eb.and([eb('canceled_at', '>=', from), eb('canceled_at', '<', to)]),
        ]),
      )
      .executeTakeFirst();
    const open = await db
      .selectFrom('obligations')
      .select((eb) => [
        eb.fn.countAll<number>().as('count'),
        eb.fn
          .coalesce(eb.fn.sum<number>(sql`amount_minor - allocated_minor`), zero)
          .as('remaining'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('status', '=', 'open')
      .executeTakeFirst();
    const settled = await db
      .selectFrom('obligations')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('status', '=', 'settled')
      .where('settled_at', '>=', from)
      .where('settled_at', '<', to)
      .executeTakeFirst();
    const receipts = await db
      .selectFrom('receipts')
      .select((eb) => [
        eb.fn
          .coalesce(
            eb.fn.sum<number>(
              sql`case when source_kind = 'payment_attempt' then amount_minor else 0 end`,
            ),
            zero,
          )
          .as('processor'),
        eb.fn
          .coalesce(
            eb.fn.sum<number>(
              sql`case when source_kind = 'cash_tender' then amount_minor else 0 end`,
            ),
            zero,
          )
          .as('cash'),
        eb.fn.coalesce(eb.fn.sum<number>('excess_minor'), zero).as('excess'),
        eb.fn.coalesce(eb.fn.sum<number>('processor_fee_minor'), zero).as('fees'),
        eb.fn.countAll<number>().as('count'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('received_at', '>=', from)
      .where('received_at', '<', to)
      .executeTakeFirst();
    const refunds = await db
      .selectFrom('refund_attempts')
      .select((eb) => [
        eb.fn
          .coalesce(
            // R4-PROVIDER-OUTCOMES-02: a reversed refund returned nothing.
            eb.fn.sum<number>(
              sql`case when status = 'succeeded' and reversed_at is null then amount_minor else 0 end`,
            ),
            zero,
          )
          .as('succeeded'),
        eb.fn
          .coalesce(
            eb.fn.sum<number>(
              sql`case when reservation_status = 'reserved' then amount_minor else 0 end`,
            ),
            zero,
          )
          .as('reserved'),
        eb.fn
          .coalesce(eb.fn.sum<number>(sql`case when status = 'unknown' then 1 else 0 end`), zero)
          .as('unknown'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .executeTakeFirst();
    const credits = await db
      .selectFrom('credits')
      .select((eb) => [
        eb.fn
          .coalesce(
            eb.fn.sum<number>(
              sql`case when status <> 'pending_approval' then original_minor else 0 end`,
            ),
            zero,
          )
          .as('issued'),
        eb.fn
          .coalesce(eb.fn.sum<number>(sql`original_minor - remaining_minor`), zero)
          .as('redeemed'),
        eb.fn
          .coalesce(
            eb.fn.sum<number>(
              sql`case when status = 'pending_approval' then original_minor else 0 end`,
            ),
            zero,
          )
          .as('pending'),
      ])
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .executeTakeFirst();
    const deskKinds = await this.deskMoney(organizationId, currency, from, to);
    const settlements = await db
      .selectFrom('settlement_reconciliations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('period_start', '<', to)
      .where('period_end', '>', from)
      .orderBy('period_start')
      .execute();
    const recounts = new Map(
      settlements.flatMap((row) =>
        row.supersedes_id ? [[row.supersedes_id, row.id] as const] : [],
      ),
    );
    const unknownPayments = await db
      .selectFrom('payment_attempts')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('organization_id', '=', organizationId)
      .where('status', '=', 'unknown')
      .executeTakeFirst();
    const recovery = await db
      .selectFrom('checkouts')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('organization_id', '=', organizationId)
      .where('status', '=', 'recovery_required')
      .executeTakeFirst();
    // MONEY-03: point-of-sale money is no receipt and no cash tender; it is reported beside them.
    const posCard = await this.posCardMoney(db, organizationId, currency, from, to);
    const lateFees = await this.lateFees(db, organizationId, currency, from, to);
    const disputes = await this.disputeFigures(organizationId, currency, from, to);
    const posDrawer = await db
      .selectFrom('pos_tenders')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), zero).as('total'))
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('kind', 'in', ['cash', 'external'])
      .where('status', '=', 'settled')
      .where('settled_at', '>=', from)
      .where('settled_at', '<', to)
      .executeTakeFirst();
    const posReturned = await db
      .selectFrom('pos_returns')
      .select((eb) => eb.fn.coalesce(eb.fn.sum<number>('amount_minor'), zero).as('total'))
      .where('organization_id', '=', organizationId)
      .where('currency', '=', currency)
      .where('returned_at', '>=', from)
      .where('returned_at', '<', to)
      .executeTakeFirst();
    return {
      from: from.toISOString(),
      to: to.toISOString(),
      currency,
      orders: {
        count: Number(orders?.count ?? 0),
        totalMinor: Number(orders?.total ?? 0),
        paidCount: Number(orders?.paid ?? 0),
      },
      obligations: {
        openCount: Number(open?.count ?? 0),
        openRemainingMinor: Number(open?.remaining ?? 0),
        settledCount: Number(settled?.count ?? 0),
      },
      receipts: {
        processorMinor: Number(receipts?.processor ?? 0),
        cashMinor: Number(receipts?.cash ?? 0),
        count: Number(receipts?.count ?? 0),
        excessMinor: Number(receipts?.excess ?? 0),
      },
      refunds: {
        succeededMinor: Number(refunds?.succeeded ?? 0),
        reservedMinor: Number(refunds?.reserved ?? 0),
        unknownCount: Number(refunds?.unknown ?? 0),
      },
      credits: {
        issuedMinor: Number(credits?.issued ?? 0),
        redeemedMinor: Number(credits?.redeemed ?? 0),
        pendingApprovalMinor: Number(credits?.pending ?? 0),
      },
      processorFeesMinor:
        Number(receipts?.fees ?? 0) + posCard.feesMinor + lateFees + disputes.feesMinor,
      disputes,
      settlements: settlements.map((row) => ({
        ...toSettlement(row),
        supersededById: recounts.get(row.id) ?? null,
      })),
      cash: {
        recordedMinor: deskKinds.reduce((acc, k) => acc + k.recordedMinor, 0),
        unreconciledMinor: deskKinds.reduce((acc, k) => acc + k.unreconciledMinor, 0),
        takenBackMinor: deskKinds.reduce((acc, k) => acc + k.takenBackMinor, 0),
        kinds: deskKinds,
      },
      pointOfSale: {
        cardMinor: posCard.grossMinor,
        drawerMinor: Number(posDrawer?.total ?? 0),
        processorFeesMinor: posCard.feesMinor,
        returnedMinor: Number(posReturned?.total ?? 0),
      },
      exceptions: {
        unknownPayments: Number(unknownPayments?.count ?? 0),
        recoveryRequiredCheckouts: Number(recovery?.count ?? 0),
      },
      ledger: await this.ledger.balances(db, organizationId, currency),
    };
  }
}
