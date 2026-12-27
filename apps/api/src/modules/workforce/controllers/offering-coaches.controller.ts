import { Controller, Get, Param, ParseUUIDPipe } from '@nestjs/common';
import type { OfferingCoaches, Principal } from '@sportspark/contracts';
import { CurrentPrincipal } from '../../../kernel';
import { OfferingCoachesService } from '../services/offering-coaches.service';

/** The coaches of a published activity, by name only, for a signed-in reader (M 3d, §4.14). */
@Controller('offerings')
export class OfferingCoachesController {
  constructor(private readonly coaches: OfferingCoachesService) {}

  @Get(':id/coaches')
  forOffering(
    @CurrentPrincipal() principal: Principal,
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<OfferingCoaches> {
    return this.coaches.forOffering(principal, id);
  }
}
