import { Controller, Get, Post } from '@nestjs/common';
import {
  CreateRefundBody,
  ListPaymentsQuery,
  ListRefundsQuery,
  z,
  type Page,
  type PaymentAttempt,
  type PaymentDetail,
  type Principal,
  type Refund,
} from '@sportspark/contracts';
import {
  AllowedDuringRecovery,
  CurrentPrincipal,
  Idempotent,
  RefusedDuringRecovery,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { CorrelationId } from '../finance.shared';
import { MoneyReadsService } from '../services/money-reads.service';
import { PaymentsService } from '../services/payments.service';
import { RefundsService } from '../services/refunds.service';

const IdParams = z.object({ id: z.uuid() });

/** Payment attempts, `POST /v1/payments/{id}/refunds` (SPK-PAY-008) and reconciliation (SPK-PAY-007). */
@RefusedDuringRecovery()
@Controller()
export class PaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly refunds: RefundsService,
    private readonly reads: MoneyReadsService,
  ) {}

  /** FIN-02 (SPK-PAY-007, SCR-S-36): finance readers list attempts by state and target. */
  @Get('payments')
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListPaymentsQuery) query: z.infer<typeof ListPaymentsQuery>,
  ): Promise<Page<PaymentAttempt>> {
    return this.reads.listPayments(principal, query);
  }

  @Get('payments/:id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<PaymentDetail> {
    return this.payments.get(principal, params.id);
  }

  /** FIN-02 (SPK-PAY-008, SCR-S-37): finance readers list refunds by payment and state. */
  @Get('refunds')
  listRefunds(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListRefundsQuery) query: z.infer<typeof ListRefundsQuery>,
  ): Promise<Page<Refund>> {
    return this.reads.listRefunds(principal, query);
  }

  @Post('payments/:id/refunds')
  @Idempotent()
  refund(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(CreateRefundBody) body: z.infer<typeof CreateRefundBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<Refund> {
    return this.refunds.request(principal, params.id, body, correlationId);
  }

  // §5.8, SPK-AT-028: reconciling provider facts is how recovery ends.
  @AllowedDuringRecovery()
  @Post('payments/:id/reconcile')
  @Idempotent()
  reconcilePayment(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PaymentAttempt> {
    return this.payments.reconcileCommand(principal, params.id, correlationId);
  }

  @Get('refunds/:id')
  getRefund(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<Refund> {
    return this.refunds.get(principal, params.id);
  }

  // §5.8, SPK-AT-028: reconciling provider facts is how recovery ends.
  @AllowedDuringRecovery()
  @Post('refunds/:id/reconcile')
  @Idempotent()
  reconcileRefund(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @CorrelationId() correlationId: string | null,
  ): Promise<Refund> {
    return this.refunds.reconcileCommand(principal, params.id, correlationId);
  }
}
