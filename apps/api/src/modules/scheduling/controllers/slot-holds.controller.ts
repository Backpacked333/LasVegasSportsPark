import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  CreateSlotHoldBody,
  ExtendSlotHoldBody,
  ListSlotHoldsQuery,
  ReleaseSlotHoldBody,
  z,
  type CreateSlotHoldInput,
  type ExtendSlotHoldInput,
  type Principal,
  type ReleaseSlotHoldInput,
  type SlotHold,
  type SlotHoldList,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  RecordAuthority,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { SlotHoldsService } from '../services/slot-holds.service';
import { CorrelationId } from './correlation.decorator';

const IdParams = z.object({ id: z.uuid() });

/** Slot holds kept by the server (SPK-SCHED-011, proposed amendment PA-18; staff S 2b, S 5a). */
@Controller('slot-holds')
export class SlotHoldsController {
  constructor(private readonly holds: SlotHoldsService) {}

  @Post()
  @Idempotent()
  @RecordAuthority('future_schedule')
  place(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(CreateSlotHoldBody) body: CreateSlotHoldInput,
    @CorrelationId() correlationId: string,
  ): Promise<SlotHold> {
    return this.holds.place(principal, body, correlationId);
  }

  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListSlotHoldsQuery) query: ListSlotHoldsQuery,
  ): Promise<SlotHoldList> {
    return this.holds.list(principal, query);
  }

  @Get(':id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<SlotHold> {
    return this.holds.get(principal, params.id);
  }

  @Post(':id/extend')
  @HttpCode(200)
  @Idempotent()
  @RecordAuthority('future_schedule')
  extend(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(ExtendSlotHoldBody) body: ExtendSlotHoldInput,
    @CorrelationId() correlationId: string,
  ): Promise<SlotHold> {
    return this.holds.extend(principal, params.id, body, correlationId);
  }

  @Post(':id/release')
  @HttpCode(200)
  @Idempotent()
  @RecordAuthority('future_schedule')
  release(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(ReleaseSlotHoldBody) body: ReleaseSlotHoldInput,
    @CorrelationId() correlationId: string,
  ): Promise<SlotHold> {
    return this.holds.release(principal, params.id, body, correlationId);
  }
}
