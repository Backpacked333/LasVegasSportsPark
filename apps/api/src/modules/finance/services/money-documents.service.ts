/**
 * Money documents (SPK-PAY-019, **Proposed** amendment PA-17; capability `money_documents`,
 * DEC-118 pending; redesign handoff M 4b "Download PDF" and M 4a "Tax summary").
 *
 * - **Asking for a link** is the authorized step. It passes the read the document is made from
 *   itself (`PaymentsService.get`, `FinanceDeskService.personMoney`), so whoever cannot read the
 *   payment or the person's money learns nothing (§4.10), then the document action for the same
 *   target, then the capability. A link is recorded with who asked and until when; of
 *   its secret only the SHA-256 is stored (§4.14), so the table cannot open a document.
 * - **Opening the link** needs no session: the secret is the only credential, for a few minutes
 *   (`moneyDocuments.linkMinutes`). The link names its record in the path and carries the secret
 *   in the query string (`/v1/money-documents/<id>.pdf?key=<secret>`), because the access log
 *   records paths and never query strings: the secret reaches no log of this system. The
 *   document is rendered then, from the recorded facts as they are at that moment, by the
 *   database-free renderer (`documents/money-documents.ts`); no file is stored. An unknown or
 *   expired link, and a wrong secret, are not found.
 * - A document discloses what its read discloses and less: amounts, dates, recorded descriptions,
 *   the payment reference, and a saved card's network and last four digits. It names no person
 *   and carries no provider reference.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type MoneyDocumentLink,
  type Principal,
  type ReceiptDocumentInput,
  type YearSummaryDocumentInput,
} from '@sportspark/contracts';
import { json, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  API_PREFIX,
  AuditWriter,
  AuthorizationService,
  CLOCK,
  CapabilityService,
  DATABASE,
  FacilityDirectory,
  UnitOfWork,
  snapshotActor,
  type Clock,
} from '../../../kernel';
import {
  localYearOf,
  renderReceiptPdf,
  renderYearSummaryPdf,
  type ReceiptDocumentModel,
  type YearSummaryDocumentModel,
} from '../documents/money-documents';
import { FinanceActions } from '../finance.actions';
import { FINANCE_POLICY_CONFIG, type FinancePolicyConfig } from '../finance.policy';
import { iso, minutesFrom, organizationOf } from '../finance.shared';
import { takenBackByReceipt } from './cash-tender-views';
import { FinanceCustomerScope } from './customer-scope';
import { FinanceDeskService, localYearStart } from './finance-desk.service';
import { PaymentsService } from './payments.service';

/** A link's secret is 32 random bytes in base64url; anything else is not a link. */
export const MONEY_DOCUMENT_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/u;
const LINK_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export function hashDocumentToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export interface OpenedMoneyDocument {
  fileName: string;
  body: Buffer;
}

interface DocumentSetting {
  issuerName: string | null;
  timeZone: string;
}

@Injectable()
export class MoneyDocumentsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(FINANCE_POLICY_CONFIG) private readonly config: FinancePolicyConfig,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly capabilities: CapabilityService,
    private readonly audit: AuditWriter,
    private readonly facilities: FacilityDirectory,
    private readonly scope: FinanceCustomerScope,
    private readonly payments: PaymentsService,
    private readonly desk: FinanceDeskService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Asking for a link (signed in; authorized like the read)
  // -------------------------------------------------------------------------------------------

  /** POST /payments/{id}/receipt-document */
  async receiptLink(
    principal: Principal,
    paymentId: string,
    _input: ReceiptDocumentInput,
    correlationId: string | null,
  ): Promise<MoneyDocumentLink> {
    const organizationId = organizationOf(principal);
    // The read itself: NOT_FOUND for anyone who may not read this payment (§4.10).
    const payment = await this.payments.get(principal, paymentId);
    await this.authorization.require(principal, FinanceActions.openReceiptDocument, {
      type: 'payment_attempt',
      id: paymentId,
      organizationId,
      subjectPersonIds: [await this.scope.subjectOf(organizationId, payment.payerPersonId)],
      protected: true,
    });
    await this.capabilities.require(organizationId, 'money_documents');
    const receipt = await this.db
      .selectFrom('receipts')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', paymentId)
      .executeTakeFirst();
    if (payment.status !== 'succeeded' || !receipt) {
      throw errors.resourceConflict('Only a payment that went through has a receipt.', {
        code: 'RECEIPT_NOT_AVAILABLE',
        status: payment.status,
      });
    }
    return this.issue(principal, correlationId, {
      organizationId,
      kind: 'receipt',
      paymentAttemptId: paymentId,
      subjectPersonId: null,
      year: null,
      action: FinanceActions.openReceiptDocument.id,
      fileName: `receipt-${paymentId.slice(0, 8)}.pdf`,
    });
  }

  /** POST /people/{id}/payment-summary-document */
  async yearSummaryLink(
    principal: Principal,
    personId: string,
    input: YearSummaryDocumentInput,
    correlationId: string | null,
  ): Promise<MoneyDocumentLink> {
    const organizationId = organizationOf(principal);
    // The read itself: NOT_FOUND for anyone who may not read this person's money (§4.10).
    const summary = await this.desk.personMoney(principal, personId);
    await this.authorization.require(principal, FinanceActions.openPaymentSummaryDocument, {
      type: 'person_money',
      id: personId,
      organizationId,
      subjectPersonIds: [personId],
      protected: true,
    });
    await this.capabilities.require(organizationId, 'money_documents');
    const currentYear = localYearOf(iso(this.clock.now()), summary.yearTimeZone);
    if (input.year > currentYear) {
      throw errors.validation('That year has not begun.', { year: input.year, currentYear });
    }
    return this.issue(principal, correlationId, {
      organizationId,
      kind: 'year_summary',
      paymentAttemptId: null,
      subjectPersonId: personId,
      year: input.year,
      action: FinanceActions.openPaymentSummaryDocument.id,
      fileName: `payments-${input.year}.pdf`,
    });
  }

  private async issue(
    principal: Principal,
    correlationId: string | null,
    link: {
      organizationId: string;
      kind: 'receipt' | 'year_summary';
      paymentAttemptId: string | null;
      subjectPersonId: string | null;
      year: number | null;
      action: string;
      fileName: string;
    },
  ): Promise<MoneyDocumentLink> {
    if (!principal.personId) {
      throw errors.accessDenied('A document link is made for a signed-in person.');
    }
    const requestedBy = principal.personId;
    const id = newId();
    const token = randomBytes(32).toString('base64url');
    const expiresAt = minutesFrom(this.clock.now(), this.config.moneyDocuments.linkMinutes);
    await this.uow.run(async ({ trx }) => {
      await trx
        .insertInto('money_document_links')
        .values({
          id,
          organization_id: link.organizationId,
          kind: link.kind,
          payment_attempt_id: link.paymentAttemptId,
          subject_person_id: link.subjectPersonId,
          summary_year: link.year,
          token_hash: hashDocumentToken(token),
          requested_by_person_id: requestedBy,
          requested_by: json(snapshotActor(principal)),
          expires_at: expiresAt,
        })
        .execute();
      await this.audit.record(trx, {
        organizationId: link.organizationId,
        actor: principal,
        action: link.action,
        targetType: 'money_document_link',
        targetId: id,
        beforeRevision: null,
        afterRevision: null,
        correlationId,
        // Never the secret, and never its hash.
        details: {
          kind: link.kind,
          paymentAttemptId: link.paymentAttemptId,
          subjectPersonId: link.subjectPersonId,
          year: link.year,
          expiresAt: iso(expiresAt),
        },
      });
    });
    return {
      id,
      kind: link.kind,
      path: `/${API_PREFIX}/money-documents/${id}.pdf?key=${token}`,
      fileName: link.fileName,
      expiresAt: iso(expiresAt),
    };
  }

  // -------------------------------------------------------------------------------------------
  // Opening a link (no session: the secret is the credential)
  // -------------------------------------------------------------------------------------------

  /** GET /money-documents/{id}.pdf?key={secret} */
  async open(id: string, key: unknown): Promise<OpenedMoneyDocument> {
    if (
      !LINK_ID_SHAPE.test(id) ||
      typeof key !== 'string' ||
      !MONEY_DOCUMENT_TOKEN_SHAPE.test(key)
    ) {
      throw errors.protectedNotFound('money_document');
    }
    const link = await this.db
      .selectFrom('money_document_links')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirst();
    const now = this.clock.now();
    // The same answer for no such link, a wrong secret and an expired link (§4.10).
    if (
      !link ||
      !timingSafeEqual(
        Buffer.from(hashDocumentToken(key), 'hex'),
        Buffer.from(link.token_hash, 'hex'),
      ) ||
      new Date(link.expires_at).getTime() <= now.getTime()
    ) {
      throw errors.protectedNotFound('money_document');
    }
    if (link.kind === 'receipt' && link.payment_attempt_id) {
      const model = await this.receiptModel(link.organization_id, link.payment_attempt_id, now);
      if (!model) throw errors.protectedNotFound('money_document');
      return {
        fileName: `receipt-${link.payment_attempt_id.slice(0, 8)}.pdf`,
        body: renderReceiptPdf(model),
      };
    }
    if (link.kind === 'year_summary' && link.subject_person_id && link.summary_year) {
      const model = await this.yearSummaryModel(
        link.organization_id,
        link.subject_person_id,
        link.summary_year,
        now,
      );
      return { fileName: `payments-${link.summary_year}.pdf`, body: renderYearSummaryPdf(model) };
    }
    throw errors.protectedNotFound('money_document');
  }

  // -------------------------------------------------------------------------------------------
  // The recorded facts a document is made from
  // -------------------------------------------------------------------------------------------

  /** One facility: its name and zone. Several: no name, and their zone when they share one. */
  private async setting(organizationId: string): Promise<DocumentSetting> {
    const facilities = await this.facilities.list(organizationId);
    const zones = [...new Set(facilities.map((facility) => facility.timezone))];
    return {
      issuerName: facilities.length === 1 ? (facilities[0]?.name ?? null) : null,
      timeZone: zones.length === 1 ? (zones[0] as string) : 'UTC',
    };
  }

  /** What an order or a fee is called, as the payment history names it. */
  private async descriptions(
    organizationId: string,
    refs: ReadonlyArray<{ orderId: string | null; obligationId: string | null }>,
  ): Promise<{
    orders: Map<string, Array<{ description: string; amountMinor: number }>>;
    obligations: Map<string, string>;
  }> {
    const orderIds = [...new Set(refs.map((r) => r.orderId).filter((id): id is string => !!id))];
    const obligationIds = [
      ...new Set(refs.map((r) => r.obligationId).filter((id): id is string => !!id)),
    ];
    const orders = new Map<string, Array<{ description: string; amountMinor: number }>>();
    if (orderIds.length > 0) {
      const lines = await this.db
        .selectFrom('order_lines')
        .select(['order_id', 'description', 'total_minor'])
        .where('organization_id', '=', organizationId)
        .where('order_id', 'in', orderIds)
        .orderBy('order_id')
        .orderBy('sequence')
        .execute();
      for (const line of lines) {
        const list = orders.get(line.order_id) ?? [];
        list.push({ description: line.description, amountMinor: Number(line.total_minor) });
        orders.set(line.order_id, list);
      }
    }
    const obligations = new Map<string, string>();
    if (obligationIds.length > 0) {
      const rows = await this.db
        .selectFrom('obligations')
        .select(['id', 'description'])
        .where('organization_id', '=', organizationId)
        .where('id', 'in', obligationIds)
        .execute();
      for (const row of rows) obligations.set(row.id, row.description);
    }
    return { orders, obligations };
  }

  private async receiptModel(
    organizationId: string,
    paymentAttemptId: string,
    now: Date,
  ): Promise<ReceiptDocumentModel | null> {
    const payment = await this.payments.load(this.db, organizationId, paymentAttemptId);
    const receipt = await this.db
      .selectFrom('receipts')
      .select(['amount_minor', 'currency', 'received_at', 'order_id', 'obligation_id'])
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', paymentAttemptId)
      .executeTakeFirst();
    if (!payment || !receipt) return null;
    const setting = await this.setting(organizationId);
    const amountMinor = Number(receipt.amount_minor);
    const named = await this.descriptions(organizationId, [
      { orderId: receipt.order_id, obligationId: receipt.obligation_id },
    ]);
    const orderLines = receipt.order_id ? (named.orders.get(receipt.order_id) ?? []) : [];
    const fee = receipt.obligation_id ? named.obligations.get(receipt.obligation_id) : undefined;
    let lines: ReceiptDocumentModel['lines'];
    if (orderLines.length > 0 && sum(orderLines) === amountMinor) {
      // The payment paid the whole order: its lines as recorded.
      lines = orderLines;
    } else if (fee) {
      lines = [{ description: fee, amountMinor }];
    } else if (orderLines.length > 0) {
      // Part of an order (an installment, or the rest after a credit): the order named once.
      lines = [{ description: `${titleOf(orderLines)} (part payment)`, amountMinor }];
    } else {
      lines = [{ description: payment.pos_sale_id ? PURCHASE : PAYMENT, amountMinor }];
    }
    const method = payment.payment_method_id
      ? await this.db
          .selectFrom('payment_methods')
          .select(['brand', 'last4'])
          .where('organization_id', '=', organizationId)
          .where('id', '=', payment.payment_method_id)
          .executeTakeFirst()
      : undefined;
    const refunds = await this.db
      .selectFrom('refund_attempts')
      .select(['status', 'amount_minor', 'created_at', 'resolved_at', 'reversed_at'])
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', paymentAttemptId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return {
      issuerName: setting.issuerName,
      reference: paymentAttemptId,
      paidAt: iso(receipt.received_at),
      timeZone: setting.timeZone,
      currency: receipt.currency,
      amountMinor,
      method: method?.last4 ? `${cardNetwork(method.brand)} ending ${method.last4}` : null,
      lines,
      refunds: refunds.map((refund) => ({
        at: iso(refund.resolved_at ?? refund.created_at),
        amountMinor: Number(refund.amount_minor),
        // A refund the provider later reported failed returned nothing (§4.11): never "Refunded".
        status: refund.reversed_at ? 'failed' : refund.status,
      })),
      generatedAt: iso(now),
    };
  }

  private async yearSummaryModel(
    organizationId: string,
    personId: string,
    year: number,
    now: Date,
  ): Promise<YearSummaryDocumentModel> {
    const setting = await this.setting(organizationId);
    // 1 July lies in the calendar year on every clock, so the year it starts is the one asked for.
    const from = localYearStart(new Date(Date.UTC(year, 6, 1)), setting.timeZone);
    const next = localYearStart(new Date(Date.UTC(year + 1, 6, 1)), setting.timeZone);
    const ids = await this.scope.idsOf(organizationId, personId);
    // The same facts as "Paid this year" and "Refunded this year" of the money summary.
    const received = await this.db
      .selectFrom('receipts')
      .select([
        'id',
        'payment_attempt_id',
        'amount_minor',
        'currency',
        'received_at',
        'order_id',
        'obligation_id',
      ])
      .where('organization_id', '=', organizationId)
      .where('payer_person_id', 'in', ids)
      .where('received_at', '>=', from)
      .where('received_at', '<', next)
      .where('received_at', '<=', now)
      .orderBy('received_at')
      .orderBy('id')
      .execute();
    // SPK-PAY-012: a payment recorded by mistake and a returned check were never paid; money handed
    // back at the desk is listed beside card refunds.
    const taken = await takenBackByReceipt(
      this.db,
      organizationId,
      received.map((r) => r.id),
    );
    const receipts = received.filter((r) => (taken.get(r.id)?.reversedMinor ?? 0) === 0);
    const handedBack = await this.db
      .selectFrom('cash_tender_reversals as r')
      .innerJoin('receipts as p', (join) =>
        join
          .onRef('p.organization_id', '=', 'r.organization_id')
          .onRef('p.cash_tender_id', '=', 'r.cash_tender_id'),
      )
      .select([
        'r.amount_minor',
        'r.currency',
        'p.order_id',
        'p.obligation_id',
        'r.reversed_at as at',
      ])
      .where('r.organization_id', '=', organizationId)
      .where('p.payer_person_id', 'in', ids)
      .where('r.kind', '=', 'refund')
      .where('r.reversed_at', '>=', from)
      .where('r.reversed_at', '<', next)
      .where('r.reversed_at', '<=', now)
      .orderBy('r.reversed_at')
      .orderBy('r.id')
      .execute();
    const cardRefunds = await this.db
      .selectFrom('refund_attempts as r')
      .innerJoin('payment_attempts as p', (join) =>
        join
          .onRef('p.organization_id', '=', 'r.organization_id')
          .onRef('p.id', '=', 'r.payment_attempt_id'),
      )
      .select([
        'r.id',
        'r.amount_minor',
        'r.currency',
        'p.order_id',
        'p.obligation_id',
        'p.pos_sale_id',
        sql<Date>`coalesce(r.resolved_at, r.updated_at)`.as('at'),
      ])
      .where('r.organization_id', '=', organizationId)
      .where('p.payer_person_id', 'in', ids)
      .where('r.status', '=', 'succeeded')
      .where('r.reversed_at', 'is', null)
      .where(sql<boolean>`coalesce(r.resolved_at, r.updated_at) >= ${from}`)
      .where(sql<boolean>`coalesce(r.resolved_at, r.updated_at) < ${next}`)
      .orderBy('at')
      .orderBy('r.id')
      .execute();
    const refunds = [...cardRefunds, ...handedBack].sort(
      (a, b) => new Date(a.at).getTime() - new Date(b.at).getTime(),
    );
    const named = await this.descriptions(organizationId, [
      ...receipts.map((r) => ({ orderId: r.order_id, obligationId: r.obligation_id })),
      ...refunds.map((r) => ({ orderId: r.order_id, obligationId: r.obligation_id })),
    ]);
    const describe = (ref: { order_id: string | null; obligation_id: string | null }): string => {
      const lines = ref.order_id ? (named.orders.get(ref.order_id) ?? []) : [];
      if (lines.length > 0) return titleOf(lines);
      return (ref.obligation_id ? named.obligations.get(ref.obligation_id) : undefined) ?? PAYMENT;
    };
    return {
      issuerName: setting.issuerName,
      year,
      timeZone: setting.timeZone,
      payments: receipts.map((receipt) => ({
        at: iso(receipt.received_at),
        description: describe(receipt),
        reference: receipt.payment_attempt_id ?? receipt.id,
        amountMinor: Number(receipt.amount_minor),
        currency: receipt.currency,
      })),
      refunds: refunds.map((refund) => ({
        at: iso(refund.at),
        description: describe(refund),
        amountMinor: Number(refund.amount_minor),
        currency: refund.currency,
      })),
      generatedAt: iso(now),
    };
  }
}

const PAYMENT = 'Payment';
const PURCHASE = 'Purchase at the park';

function sum(lines: ReadonlyArray<{ amountMinor: number }>): number {
  return lines.reduce((total, line) => total + line.amountMinor, 0);
}

/** "Spring Rec League + 1 more": an order by its first line, as the payment history names it. */
function titleOf(lines: ReadonlyArray<{ description: string }>): string {
  const first = lines[0]?.description ?? PAYMENT;
  return lines.length > 1 ? `${first} + ${lines.length - 1} more` : first;
}

const NETWORKS: Record<string, string> = {
  visa: 'Visa',
  mastercard: 'Mastercard',
  amex: 'American Express',
  discover: 'Discover',
};

function cardNetwork(brand: string | null): string {
  return (brand ? NETWORKS[brand] : undefined) ?? 'Card';
}
