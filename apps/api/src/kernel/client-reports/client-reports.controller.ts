import { Controller, HttpCode, Logger, Post } from '@nestjs/common';
import { ClientReportSchema, maskFailureText, type ClientReport } from '@sportspark/contracts';
import { Public } from '../auth/public.decorator';
import { AnyClientVersion } from '../http/client-compatibility.guard';
import { RateLimited } from '../http/rate-limit';
import { NoRecordAuthority } from '../http/record-authority.decorator';
import { ZodBody } from '../http/zod-validation.pipe';
import { ClientReportCounter } from './client-report-counter';

/**
 * §5.11: how the people running the park learn that phones are failing, with no outside service.
 * `POST /v1/client-reports` takes a failure from the customer app or the staff site without a
 * sign-in (the failure may be why nobody can sign in), from any build (an old one too), limited per
 * address and in size. It writes one `warn` line and counts it on `GET /v1/metrics`; nothing is
 * stored, so it needs no idempotency key: a report sent twice is counted twice.
 *
 * The contract has no field for a person or a record, and the text is masked here again, whatever a
 * client sent (§4.14).
 */
@Controller('client-reports')
export class ClientReportsController {
  private readonly logger = new Logger('ClientReport');

  constructor(private readonly counter: ClientReportCounter) {}

  @Public()
  @AnyClientVersion()
  @RateLimited('client_reports')
  @NoRecordAuthority('writes a log line and a count, no record')
  @Post()
  @HttpCode(204)
  report(@ZodBody(ClientReportSchema) report: ClientReport): void {
    this.counter.add(report);
    this.logger.warn({
      message: 'client report',
      app: report.app,
      appVersion: report.appVersion,
      platform: report.platform,
      source: report.source,
      fatal: report.fatal,
      route: report.route === null ? null : maskFailureText(report.route, 200),
      failure: maskFailureText(report.message),
      ...(report.correlationId ? { failedCorrelationId: report.correlationId } : {}),
    });
  }
}
