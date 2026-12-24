import { Controller, Get } from '@nestjs/common';
import { z, type IncidentFamilyNotice, type Principal } from '@sportspark/contracts';
import { CurrentPrincipal, ZodParams } from '../../../kernel';
import { IncidentFamilyNoticeService } from '../services/incident-family-notice.service';

const IdParams = z.object({ id: z.uuid() });

/** GET /v1/incidents/{id}/family-notice (SPK-COMMS-004, SPK-DISC-001). */
@Controller('incidents/:id/family-notice')
export class IncidentFamilyNoticeController {
  constructor(private readonly notices: IncidentFamilyNoticeService) {}

  @Get()
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<IncidentFamilyNotice> {
    return this.notices.get(principal, params.id);
  }
}
