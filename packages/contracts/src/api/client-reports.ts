import { z } from '../zod';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';

// ---------------------------------------------------------------------------------------------
// Client failure reports (§5.11 observability, §4.14)
// ---------------------------------------------------------------------------------------------

/** The most a report's body may hold, in bytes: the longest valid report fits several times. */
export const CLIENT_REPORT_LIMIT_BYTES = 8_192;
export const CLIENT_REPORT_MESSAGE_MAX = 500;
const ROUTE_MAX = 200;

/** The most of a failure's text that is read: some hold a whole file, and a phone waits for this. */
const READ_MAX = 2_000;

/**
 * Takes out of a failure's text what can point at a person or open a record (§4.14: no personal
 * data in logs): addresses and routes lose their query and fragment, and email addresses, record ids,
 * quoted data, one-time codes, phone numbers and other long numbers are replaced by a word. What is
 * left is one line that says what went wrong. The clients mask before they send
 * (`maskFailureText` in packages/api-client, kept equal by `contract-drift.spec.ts`) and the API
 * masks again before it logs.
 */
export function maskFailureText(text: string, max: number = CLIENT_REPORT_MESSAGE_MAX): string {
  // In single quotes only a phrase is data: one word is the name of something in the code.
  return text
    .slice(0, READ_MAX)
    .replace(/(\bhttps?:\/\/[^\s?#"']+)[?#][^\s"']*/giu, '$1')
    .replace(/(?<=[\w/\]])(?:\?[\w.%[\]-]+=|#)[^\s"']*/gu, '')
    .replace(/[^\s@"'<>(),;]+@[^\s@"'<>(),;]+\.[0-9A-Za-z-]+/gu, '[email]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu, '[id]')
    .replace(/"[^"]*(?:"|$)/gu, '"[data]"')
    .replace(/(?<!\w)'(?:[^'\s]|(?<=\w)'(?=\w))*\s(?:[^']|(?<=\w)'(?=\w))*(?:'|$)/gu, "'[data]'")
    .replace(/\b(?=[A-Za-z_-]*\d)(?=[\d_-]*[A-Za-z])[A-Za-z0-9_-]{16,}/gu, '[code]')
    .replace(/\+?\(?\d(?:[\s().-]{0,2}\d){4,}/gu, '[number]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, max);
}

/**
 * What a client says about a failure nothing on the screen handled. Strict: there is no field for
 * who was signed in, what they typed or what they were looking at, and any other field is refused.
 */
export const ClientReportSchema = z
  .strictObject({
    app: z.enum(['customer', 'staff']),
    /** `render`: a screen failed to draw; `global`: nothing caught the error; the rest as named. */
    source: z.enum(['render', 'global', 'window_error', 'unhandled_rejection']),
    message: z.string().min(1).max(CLIENT_REPORT_MESSAGE_MAX),
    /** The screen's route with its parameters by name (`people/[id]`), never their values. */
    route: z.string().min(1).max(ROUTE_MAX).nullable(),
    appVersion: z.string().regex(/^[0-9A-Za-z.+-]{1,40}$/u),
    platform: z.enum(['ios', 'android', 'web']),
    /** The correlation id of the API answer that failed, if one did (§4.10). */
    correlationId: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{8,128}$/u)
      .nullable(),
    /** The app would have closed (or did). */
    fatal: z.boolean(),
  })
  .openapi('ClientReport');
export type ClientReport = z.infer<typeof ClientReportSchema>;

openApiRegistry.registerPath({
  method: 'post',
  path: '/client-reports',
  summary:
    'Report a failure in the customer app or the staff site (no sign-in; nothing personal; rate limited per address; one log line and a count, nothing stored) (§5.11)',
  tags: ['Operations'],
  security: [],
  request: { body: { content: { 'application/json': { schema: ClientReportSchema } } } },
  responses: {
    204: { description: 'Noted' },
    400: {
      description: 'Not a client report, or larger than one may be',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
    429: {
      description: 'Too many reports from this address',
      content: { 'application/json': { schema: ErrorResponseSchema } },
    },
  },
});
