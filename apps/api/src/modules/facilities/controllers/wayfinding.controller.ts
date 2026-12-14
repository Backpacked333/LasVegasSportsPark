import { Controller, Get, HttpCode, Patch, Post } from '@nestjs/common';
import {
  CreateFacilityGateBody,
  RemoveFacilityGateBody,
  SetSpaceGateBody,
  SetWalkTimeBody,
  UpdateFacilityGateBody,
  z,
  type CreateFacilityGateInput,
  type FacilityGate,
  type FacilityWayfinding,
  type GateRemoved,
  type Principal,
  type RemoveFacilityGateInput,
  type SetSpaceGateInput,
  type SetWalkTimeInput,
  type SpaceGateOutcome,
  type UpdateFacilityGateInput,
  type WalkTimeOutcome,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
} from '../../../kernel';
import { WayfindingService } from '../services/wayfinding.service';
import { CorrelationId } from './correlation.decorator';

const IdParams = z.object({ id: z.uuid() });
type Id = z.infer<typeof IdParams>;
const PLACE_FACT = 'A fact about the place (gates, walk times), not a §5.3 record category';

/** Gates, the gate a space is reached through and walk times (migration 0976, SPK-UX-004). */
@Controller()
export class WayfindingController {
  constructor(private readonly wayfinding: WayfindingService) {}

  @Get('facilities/:id/wayfinding')
  read(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: Id,
  ): Promise<FacilityWayfinding> {
    return this.wayfinding.read(principal, params.id);
  }

  @Post('facility-gates')
  @NoRecordAuthority(PLACE_FACT)
  @Idempotent()
  createGate(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(CreateFacilityGateBody) body: CreateFacilityGateInput,
    @CorrelationId() correlationId: string,
  ): Promise<FacilityGate> {
    return this.wayfinding.createGate(principal, body, correlationId);
  }

  @Patch('facility-gates/:id')
  @NoRecordAuthority(PLACE_FACT)
  @Idempotent()
  updateGate(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: Id,
    @ZodBody(UpdateFacilityGateBody) body: UpdateFacilityGateInput,
    @CorrelationId() correlationId: string,
  ): Promise<FacilityGate> {
    return this.wayfinding.updateGate(principal, params.id, body, correlationId);
  }

  @Post('facility-gates/:id/remove')
  @NoRecordAuthority(PLACE_FACT)
  @HttpCode(200)
  @Idempotent()
  removeGate(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: Id,
    @ZodBody(RemoveFacilityGateBody) body: RemoveFacilityGateInput,
    @CorrelationId() correlationId: string,
  ): Promise<GateRemoved> {
    return this.wayfinding.removeGate(principal, params.id, body, correlationId);
  }

  @Post('space-gates')
  @NoRecordAuthority(PLACE_FACT)
  @HttpCode(200)
  @Idempotent()
  setSpaceGate(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(SetSpaceGateBody) body: SetSpaceGateInput,
    @CorrelationId() correlationId: string,
  ): Promise<SpaceGateOutcome> {
    return this.wayfinding.setSpaceGate(principal, body, correlationId);
  }

  @Post('walk-times')
  @NoRecordAuthority(PLACE_FACT)
  @HttpCode(200)
  @Idempotent()
  setWalkTime(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(SetWalkTimeBody) body: SetWalkTimeInput,
    @CorrelationId() correlationId: string,
  ): Promise<WalkTimeOutcome> {
    return this.wayfinding.setWalkTime(principal, body, correlationId);
  }
}
