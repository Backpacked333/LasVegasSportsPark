import { Controller, Get, Post } from '@nestjs/common';
import {
  ListInjuryNoticesQuery,
  RecordFamilyContactBody,
  z,
  type InjuryNotice,
  type InjuryNoticeList,
  type Principal,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { CorrelationId } from '../competition.shared';
import { InjuryNoticesService } from '../services/injury-notices.service';

const IdParams = z.object({ id: z.uuid() });

/** Injuries in the limited form, and the phone calls to the family (SPK-DISC-001, §4.14). */
@Controller()
export class InjuryNoticesController {
  constructor(private readonly injuries: InjuryNoticesService) {}

  @Get('injury-notices')
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListInjuryNoticesQuery) query: ListInjuryNoticesQuery,
  ): Promise<InjuryNoticeList> {
    return this.injuries.list(principal, query);
  }

  @Get('injury-notices/:id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<InjuryNotice> {
    return this.injuries.get(principal, params.id);
  }

  @Post('incidents/:id/family-contact')
  @NoRecordAuthority('Who was phoned about an injury; incidents are not a §5.3 record category')
  @Idempotent()
  recordContact(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(RecordFamilyContactBody) body: z.infer<typeof RecordFamilyContactBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<InjuryNotice> {
    return this.injuries.recordContact(principal, params.id, body, correlationId);
  }
}
