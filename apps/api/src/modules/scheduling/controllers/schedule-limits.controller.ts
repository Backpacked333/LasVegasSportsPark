import { Controller, Get } from '@nestjs/common';
import { z, type Principal, type ScheduleLimits } from '@sportspark/contracts';
import { CurrentPrincipal, ZodParams } from '../../../kernel';
import { SchedulePlanningService } from '../services/schedule-planning.service';

const IdParams = z.object({ id: z.uuid() });

/** SPK-SCHED-004: the limits the conflict check applies at a facility, read before planning. */
@Controller('facilities')
export class ScheduleLimitsController {
  constructor(private readonly planning: SchedulePlanningService) {}

  @Get(':id/schedule-limits')
  limits(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<ScheduleLimits> {
    return this.planning.limits(principal, params.id);
  }
}
