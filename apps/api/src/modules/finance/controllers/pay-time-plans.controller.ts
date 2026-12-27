/**
 * An installment plan chosen when paying a fee, and managing a plan (SPK-PAY-018, **Proposed**
 * amendment PA-16; capability `pay_time_installments`). The payer's own routes: no staff role
 * reaches them (`finance.choose_installment_plan` and `finance.manage_own_installment_plan` have
 * no staff roles).
 */
import { Controller, Get, Post } from '@nestjs/common';
import {
  ChangePlanPaymentMethodBody,
  ChooseInstallmentPlanBody,
  MyInstallmentPlansQuery,
  z,
  type ChosenInstallmentPlan,
  type InstallmentOptions,
  type InstallmentPlan,
  type MyInstallmentPlanList,
  type Principal,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  RecordAuthority,
  RefusedDuringRecovery,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import type { PaymentStartedFrom } from '@sportspark/db';
import { CorrelationId, StartedFrom } from '../finance.shared';
import { PayTimePlansService } from '../services/pay-time-plans.service';

const IdParams = z.object({ id: z.uuid() });

@RefusedDuringRecovery()
@Controller()
export class PayTimePlansController {
  constructor(private readonly plans: PayTimePlansService) {}

  @Get('obligations/:id/installment-options')
  options(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<InstallmentOptions> {
    return this.plans.options(principal, params.id);
  }

  @Post('obligations/:id/installment-plan')
  @Idempotent()
  // It takes the first payment and replaces the fee by its installments (§5.6).
  @RecordAuthority('open_obligation')
  choose(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(ChooseInstallmentPlanBody) body: z.infer<typeof ChooseInstallmentPlanBody>,
    @CorrelationId() correlationId: string | null,
    @StartedFrom() startedFrom: PaymentStartedFrom,
  ): Promise<ChosenInstallmentPlan> {
    return this.plans.choose(principal, params.id, body, correlationId, startedFrom);
  }

  @Get('me/installment-plans')
  mine(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(MyInstallmentPlansQuery) query: z.infer<typeof MyInstallmentPlansQuery>,
  ): Promise<MyInstallmentPlanList> {
    return this.plans.mine(principal, query);
  }

  @Post('installment-plans/:id/payment-method')
  @Idempotent()
  @NoRecordAuthority('A customer payment authorization: not a §5.3 record category')
  changeMethod(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(ChangePlanPaymentMethodBody) body: z.infer<typeof ChangePlanPaymentMethodBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<InstallmentPlan> {
    return this.plans.changeMethod(principal, params.id, body, correlationId);
  }
}
