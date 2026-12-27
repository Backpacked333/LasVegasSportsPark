/**
 * Money documents (SPK-PAY-019, **Proposed** amendment PA-17; capability `money_documents`,
 * DEC-118; redesign handoff M 4b "Download PDF" and M 4a "Tax summary").
 *
 * - A document is a PDF rendered by the server from recorded facts each time it is opened: the
 *   receipt of one payment that went through, or one person's payments of one calendar year.
 * - A signed-in person asks for a link; asking passes the same authorization as the read the
 *   document is made from (`GET /payments/{id}`, `GET /people/{id}/money-summary`). The link holds
 *   an unguessable secret, works for a few minutes, and is returned once: only the SHA-256 of the
 *   secret is stored (§4.14), and a replay of the request answers IDEMPOTENCY_SECRET_WITHHELD.
 * - The link is then the only credential, so a browser or a PDF viewer can open it without the
 *   app's session.
 */
import { z } from '../zod';
import { withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';

export const MoneyDocumentKindSchema = z
  .enum(['receipt', 'year_summary'])
  .openapi('MoneyDocumentKind');
export type MoneyDocumentKind = z.infer<typeof MoneyDocumentKindSchema>;

export const MoneyDocumentLinkSchema = z
  .object({
    id: z.uuid(),
    kind: MoneyDocumentKindSchema,
    /** `/v1/money-documents/<id>.pdf?key=<secret>`, to open against the API's origin. Returned once. */
    path: z.string(),
    /** A name to save the file under; it names no person. */
    fileName: z.string(),
    expiresAt: Instant,
  })
  .openapi('MoneyDocumentLink', {
    description:
      'A short-lived link to a PDF. Anyone holding the link can open the document until it expires, so it is handed only to the person who asked.',
  });
export type MoneyDocumentLink = z.infer<typeof MoneyDocumentLinkSchema>;

export const ReceiptDocumentBody = withCommandMeta({}).openapi('ReceiptDocumentRequest');
export type ReceiptDocumentInput = z.infer<typeof ReceiptDocumentBody>;

export const YearSummaryDocumentBody = withCommandMeta({
  /** The calendar year on the facility's clock; the current year gives the year so far. */
  year: z.number().int().min(2000).max(2999),
}).openapi('YearSummaryDocumentRequest');
export type YearSummaryDocumentInput = z.infer<typeof YearSummaryDocumentBody>;

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------

const IdParams = z.object({ id: z.uuid() });
const IdempotencyHeaders = z.object({ 'Idempotency-Key': z.string().min(8).max(128) });
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const err = (description: string) => ok(description, ErrorResponseSchema);

openApiRegistry.registerPath({
  method: 'post',
  path: '/payments/{id}/receipt-document',
  summary:
    'A short-lived link to the receipt of a payment as a PDF; the link is returned once (capability money_documents; SPK-PAY-019, Proposed PA-17)',
  description:
    'Authorized exactly like GET /payments/{id}. Only a payment that went through has a receipt.',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: ReceiptDocumentBody } } },
  },
  responses: {
    201: ok('The link', MoneyDocumentLinkSchema),
    400: err('Validation failed'),
    403: err('Access denied, or CAPABILITY_DISABLED'),
    404: err('Not found or not visible'),
    409: err('RECEIPT_NOT_AVAILABLE (the payment did not go through), or IDEMPOTENCY_*'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/people/{id}/payment-summary-document',
  summary:
    "A short-lived link to a person's payments of one calendar year as a PDF; the link is returned once (capability money_documents; SPK-PAY-019, Proposed PA-17)",
  description:
    'Authorized exactly like GET /people/{id}/money-summary. The year is a calendar year on the facility clock, not later than the current one.',
  tags: ['Finance'],
  request: {
    params: IdParams,
    headers: IdempotencyHeaders,
    body: { content: { 'application/json': { schema: YearSummaryDocumentBody } } },
  },
  responses: {
    201: ok('The link', MoneyDocumentLinkSchema),
    400: err('Validation failed (a year that has not begun)'),
    403: err('Access denied, or CAPABILITY_DISABLED'),
    404: err('Not found or not visible'),
    409: err('IDEMPOTENCY_*'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/money-documents/{id}.pdf',
  summary: 'Open a money document by its link (PDF)',
  description:
    'Implements SPK-PAY-019 (Proposed PA-17). Authorized by the link alone: the secret is the `key` query parameter, which is never logged. An unknown or expired link and a wrong secret are not found. The document is rendered from the recorded facts as they are now and is never cacheable.',
  tags: ['Finance'],
  security: [],
  request: {
    params: z.object({ id: z.string() }) as never,
    query: z.object({ key: z.string() }) as never,
  },
  responses: {
    200: {
      description: 'The document',
      content: { 'application/pdf': { schema: z.string() } },
    },
    404: err('Unknown or expired link, or a wrong secret'),
  },
});
