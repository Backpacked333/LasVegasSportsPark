import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  ListExpectedAbsencesQuery,
  RecordExpectedAbsenceBody,
  WithdrawExpectedAbsenceBody,
  z,
  type ExpectedAbsence,
  type ExpectedAbsenceList,
  type Principal,
  type RecordExpectedAbsenceInput,
  type WithdrawExpectedAbsenceInput,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { ExpectedAbsencesService } from '../services/expected-absences.service';
import { CorrelationId } from './correlation.decorator';

const IdParams = z.object({ id: z.uuid() });
const NOT_A_RECORD_CATEGORY =
  'An expectation told to the desk; not an attendance observation or a §5.3 record category.';

/** "Not coming" recorded by the desk (PA-19, SPK-ENTRY-009): proposed, behind `expected_absence`. */
@Controller('expected-absences')
export class ExpectedAbsencesController {
  constructor(private readonly absences: ExpectedAbsencesService) {}

  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListExpectedAbsencesQuery) query: ListExpectedAbsencesQuery,
  ): Promise<ExpectedAbsenceList> {
    return this.absences.list(principal, query);
  }

  @Post()
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD_CATEGORY)
  record(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(RecordExpectedAbsenceBody) body: RecordExpectedAbsenceInput,
    @CorrelationId() correlationId: string | null,
  ): Promise<ExpectedAbsence> {
    return this.absences.record(principal, body, correlationId);
  }

  @Post(':id/withdraw')
  @HttpCode(200)
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD_CATEGORY)
  withdraw(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(WithdrawExpectedAbsenceBody) body: WithdrawExpectedAbsenceInput,
    @CorrelationId() correlationId: string | null,
  ): Promise<ExpectedAbsence> {
    return this.absences.withdraw(principal, params.id, body, correlationId);
  }
}
