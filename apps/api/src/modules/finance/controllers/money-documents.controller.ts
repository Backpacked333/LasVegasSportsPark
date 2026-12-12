/**
 * Money documents (SPK-PAY-019, **Proposed** amendment PA-17; capability `money_documents`).
 *
 * Asking for a link is a signed-in command authorized like the read the document is made from;
 * opening the link is public to the auth guard because the link's secret is its only credential.
 * Neither is refused during recovery: a document moves no money and reads recorded facts, as the
 * reads it is made from stay available.
 */
import { Controller, Get, Param, Post, Query, Res, StreamableFile } from '@nestjs/common';
import {
  ReceiptDocumentBody,
  YearSummaryDocumentBody,
  z,
  type MoneyDocumentLink,
  type Principal,
} from '@sportspark/contracts';
import type { Response } from 'express';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  Public,
  ZodBody,
  ZodParams,
} from '../../../kernel';
import { CorrelationId } from '../finance.shared';
import { MoneyDocumentsService } from '../services/money-documents.service';

const IdParams = z.object({ id: z.uuid() });

/** A link is not a record of any §5.3 system; the payment and its receipt are not changed. */
const NOT_A_RECORD = 'Makes a short-lived link to a document; no §5.3 record is changed';

@Controller()
export class MoneyDocumentsController {
  constructor(private readonly documents: MoneyDocumentsService) {}

  @Post('payments/:id/receipt-document')
  // The link's secret is in `path`: returned once, never kept in the idempotency store (§4.14).
  @Idempotent({ withhold: ['path'] })
  @NoRecordAuthority(NOT_A_RECORD)
  receipt(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(ReceiptDocumentBody) body: z.infer<typeof ReceiptDocumentBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<MoneyDocumentLink> {
    return this.documents.receiptLink(principal, params.id, body, correlationId);
  }

  @Post('people/:id/payment-summary-document')
  @Idempotent({ withhold: ['path'] })
  @NoRecordAuthority(NOT_A_RECORD)
  yearSummary(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(YearSummaryDocumentBody) body: z.infer<typeof YearSummaryDocumentBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<MoneyDocumentLink> {
    return this.documents.yearSummaryLink(principal, params.id, body, correlationId);
  }

  /**
   * The secret is in the query string, which the access log never records. Headers are set only
   * on success, so an error keeps the JSON error contract. The response is never cacheable, is not
   * sniffed, sends no referrer, and tells a crawler that finds the address to keep nothing.
   */
  @Public()
  @Get('money-documents/:id.pdf')
  async open(
    @Param('id') id: string,
    @Query('key') key: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const document = await this.documents.open(id, key);
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Robots-Tag', 'noindex, nofollow');
    response.setHeader('Referrer-Policy', 'no-referrer');
    return new StreamableFile(document.body, {
      type: 'application/pdf',
      disposition: `inline; filename="${document.fileName}"`,
      length: document.body.length,
    });
  }
}
