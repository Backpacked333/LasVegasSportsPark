import { Controller, Get, Put } from '@nestjs/common';
import {
  PutEmergencyContactsBody,
  z,
  type EmergencyContacts,
  type Principal,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
} from '../../../kernel';
import { CorrelationId } from '../identity.shared';
import { EmergencyContactsService } from '../services/emergency-contacts.service';

const IdParams = z.object({ id: z.uuid() });

/** Who to phone about a child (migration 0146; SPK-IAM-001, §4.14). */
@Controller('people/:id/emergency-contacts')
export class EmergencyContactsController {
  constructor(private readonly contacts: EmergencyContactsService) {}

  @Get()
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @CorrelationId() correlationId: string | null,
  ): Promise<EmergencyContacts> {
    return this.contacts.get(principal, params.id, correlationId);
  }

  @Put()
  @NoRecordAuthority("The family's emergency contacts, not a §5.3 record category")
  @Idempotent()
  replace(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(PutEmergencyContactsBody) body: z.infer<typeof PutEmergencyContactsBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<EmergencyContacts> {
    return this.contacts.replace(principal, params.id, body, correlationId);
  }
}
