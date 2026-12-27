import { Controller, Get, Post } from '@nestjs/common';
import {
  AddPaymentMethodBody,
  ListMyPaymentMethodsQuery,
  MakeDefaultPaymentMethodBody,
  RemovePaymentMethodBody,
  z,
  type Principal,
  type SavedPaymentMethod,
  type SavedPaymentMethodList,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  RateLimited,
  RefusedDuringRecovery,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import type { PaymentStartedFrom } from '@sportspark/db';
import { CorrelationId, StartedFrom } from '../finance.shared';
import { PaymentMethodsService } from '../services/payment-methods.service';

const IdParams = z.object({ id: z.uuid() });

/** A saved method is a provider reference with display facts: no §5.3 record category of any system. */
const NOT_A_RECORD = 'Saved payment methods are not a §5.3 record category';

/**
 * The signed-in person's own saved payment methods (SPK-PAY-017, proposed amendment PA-16;
 * capability `saved_payment_methods`, DEC-116 pending). Saving a method needs the capability and
 * calls the provider, so it is refused during recovery; listing, removing and choosing the default
 * never check the capability.
 */
@RefusedDuringRecovery()
@Controller('me/payment-methods')
export class PaymentMethodsController {
  constructor(private readonly methods: PaymentMethodsService) {}

  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListMyPaymentMethodsQuery) query: z.infer<typeof ListMyPaymentMethodsQuery>,
  ): Promise<SavedPaymentMethodList> {
    return this.methods.list(principal, query);
  }

  @Post()
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  add(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(AddPaymentMethodBody) body: z.infer<typeof AddPaymentMethodBody>,
    @CorrelationId() correlationId: string | null,
    @StartedFrom() startedFrom: PaymentStartedFrom,
  ): Promise<SavedPaymentMethod> {
    return this.methods.add(principal, body, correlationId, startedFrom);
  }

  /** After the provider's page: asks the provider what became of the card. Works while turned off. */
  @Post(':id/check')
  @RateLimited('payment_checks')
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  check(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @CorrelationId() correlationId: string | null,
  ): Promise<SavedPaymentMethod> {
    return this.methods.check(principal, params.id, correlationId);
  }

  @Post(':id/remove')
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  remove(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(RemovePaymentMethodBody) body: z.infer<typeof RemovePaymentMethodBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<SavedPaymentMethod> {
    return this.methods.remove(principal, params.id, body, correlationId);
  }

  @Post(':id/make-default')
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  makeDefault(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(MakeDefaultPaymentMethodBody) body: z.infer<typeof MakeDefaultPaymentMethodBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<SavedPaymentMethod> {
    return this.methods.makeDefault(principal, params.id, body, correlationId);
  }
}
