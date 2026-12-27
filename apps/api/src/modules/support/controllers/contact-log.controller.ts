import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  ListContactLogQuery,
  LogContactBody,
  RetractContactBody,
  z,
  type ContactLogEntry,
  type ContactLogList,
  type LogContactInput,
  type Principal,
  type RetractContactInput,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { ContactLogService } from '../services/contact-log.service';
import { CorrelationId } from './request-context.decorators';

const IdParams = z.object({ id: z.uuid() });
const NOT_A_RECORD_CATEGORY = 'Not a §5.3 record category: a staff contact log entry.';

/** Staff contact log (PA-19, SPK-SUPPORT-004): proposed, behind the `contact_log` switch. */
@Controller()
export class ContactLogController {
  constructor(private readonly contacts: ContactLogService) {}

  @Get('contact-log')
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListContactLogQuery) query: ListContactLogQuery,
  ): Promise<ContactLogList> {
    return this.contacts.list(principal, query);
  }

  @Post('contact-log')
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD_CATEGORY)
  log(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(LogContactBody) body: LogContactInput,
    @CorrelationId() correlationId: string | null,
  ): Promise<ContactLogEntry> {
    return this.contacts.log(principal, body, correlationId);
  }

  @Post('contact-log/:id/retract')
  @HttpCode(200)
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD_CATEGORY)
  retract(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(RetractContactBody) body: RetractContactInput,
    @CorrelationId() correlationId: string | null,
  ): Promise<ContactLogEntry> {
    return this.contacts.retract(principal, params.id, body, correlationId);
  }
}
