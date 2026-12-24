import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  AcceptAgreementsBody,
  AnswerPrivacyRequestBody,
  AskPrivacyRequestBody,
  ErasePersonBody,
  ListPrivacyRequestsQuery,
  RecordPrivacyRequestBody,
  StartPrivacyRequestBody,
  WithdrawPrivacyRequestBody,
  z,
  type MyAgreements,
  type MyPrivacyRequests,
  type Page,
  type PersonErased,
  type PersonalDataCopy,
  type Principal,
  type PrivacyRequest,
  type PrivacyRequestDetail,
  type PrivacyRequestSummary,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { CorrelationId } from '../identity.shared';
import { AgreementsService } from '../services/agreements.service';
import { PrivacyErasureService } from '../services/privacy-erasure.service';
import { PrivacyRequestsService } from '../services/privacy-requests.service';

const IdParams = z.object({ id: z.uuid() });
const NOT_IMPORTED = 'A record of this system only, not a §5.3 record category';

/** The caller's own agreements and requests about their data (SPK-IAM-001, §4.14). */
@Controller('me')
export class MyPrivacyController {
  constructor(
    private readonly agreements: AgreementsService,
    private readonly requests: PrivacyRequestsService,
  ) {}

  @Get('agreements')
  mine(@CurrentPrincipal() principal: Principal): Promise<MyAgreements> {
    return this.agreements.mine(principal);
  }

  @Post('agreements')
  @NoRecordAuthority(NOT_IMPORTED)
  @Idempotent()
  accept(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(AcceptAgreementsBody) body: z.infer<typeof AcceptAgreementsBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<MyAgreements> {
    return this.agreements.accept(principal, body, correlationId);
  }

  @Get('privacy-requests')
  requestsOfMine(@CurrentPrincipal() principal: Principal): Promise<MyPrivacyRequests> {
    return this.requests.mine(principal);
  }

  @Post('privacy-requests')
  @NoRecordAuthority(NOT_IMPORTED)
  @Idempotent()
  ask(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(AskPrivacyRequestBody) body: z.infer<typeof AskPrivacyRequestBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PrivacyRequest> {
    return this.requests.ask(principal, body, correlationId);
  }

  @Post('privacy-requests/:id/withdraw')
  @NoRecordAuthority(NOT_IMPORTED)
  @HttpCode(200)
  @Idempotent()
  withdraw(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(WithdrawPrivacyRequestBody) body: z.infer<typeof WithdrawPrivacyRequestBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PrivacyRequest> {
    return this.requests.withdraw(principal, params.id, body, correlationId);
  }
}

/** Staff handle the requests; a system administrator carries a reviewed deletion out (§4.14). */
@Controller('privacy-requests')
export class PrivacyRequestsController {
  constructor(
    private readonly requests: PrivacyRequestsService,
    private readonly erasure: PrivacyErasureService,
  ) {}

  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListPrivacyRequestsQuery) query: z.infer<typeof ListPrivacyRequestsQuery>,
  ): Promise<Page<PrivacyRequestSummary>> {
    return this.requests.list(principal, query);
  }

  @Post()
  @NoRecordAuthority(NOT_IMPORTED)
  @Idempotent()
  record(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(RecordPrivacyRequestBody) body: z.infer<typeof RecordPrivacyRequestBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PrivacyRequestSummary> {
    return this.requests.record(principal, body, correlationId);
  }

  @Get(':id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<PrivacyRequestDetail> {
    return this.requests.get(principal, params.id);
  }

  @Get(':id/data')
  copy(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PersonalDataCopy> {
    return this.requests.copy(principal, params.id, correlationId);
  }

  @Post(':id/start')
  @NoRecordAuthority(NOT_IMPORTED)
  @HttpCode(200)
  @Idempotent()
  start(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(StartPrivacyRequestBody) body: z.infer<typeof StartPrivacyRequestBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    return this.requests.start(principal, params.id, body, correlationId);
  }

  @Post(':id/decline')
  @NoRecordAuthority(NOT_IMPORTED)
  @HttpCode(200)
  @Idempotent()
  decline(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(AnswerPrivacyRequestBody) body: z.infer<typeof AnswerPrivacyRequestBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    return this.requests.decline(principal, params.id, body, correlationId);
  }

  @Post(':id/complete')
  @NoRecordAuthority(NOT_IMPORTED)
  @HttpCode(200)
  @Idempotent()
  complete(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(AnswerPrivacyRequestBody) body: z.infer<typeof AnswerPrivacyRequestBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    return this.requests.complete(principal, params.id, body, correlationId);
  }

  /** The sign-ins are answered once and kept nowhere (§4.9 `withhold`). */
  @Post(':id/erase')
  @NoRecordAuthority(NOT_IMPORTED)
  @HttpCode(200)
  @Idempotent({ withhold: ['signIns'] })
  erase(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(ErasePersonBody) body: z.infer<typeof ErasePersonBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<PersonErased> {
    return this.erasure.erase(principal, params.id, body, correlationId);
  }
}
