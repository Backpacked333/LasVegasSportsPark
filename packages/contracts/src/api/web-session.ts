import { z } from '../zod';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';

// ---------------------------------------------------------------------------------------------
// The browser session of the customer app (SPK-UX-001 as PA-23 proposes, §4.13, §4.14; ADR-010)
// ---------------------------------------------------------------------------------------------

/** What the page brings back from the sign-in service. It never sees the refresh token. */
export const StartWebSessionBody = z
  .strictObject({
    /** The code the sign-in service sent the browser back with. It is good for one exchange. */
    code: z.string().min(1).max(4_000),
    /** RFC 7636 §4.1: the secret this sign-in was started with. */
    codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/u),
    /** The nonce this sign-in was started with (OpenID Connect Core §3.1.2.1). */
    nonce: z.string().regex(/^[A-Za-z0-9_-]{32,200}$/u),
    /** "Keep me signed in on this device" (DEC-134). Without it the session ends with the browser. */
    keepSignedIn: z.boolean().default(false),
  })
  .openapi('StartWebSessionBody');
export type StartWebSessionBody = z.infer<typeof StartWebSessionBody>;

export const WebSessionSchema = z
  .object({
    /** The bearer token of every other request. The page keeps it in memory only. */
    accessToken: z.string(),
    /** When it stops being accepted, when the sign-in service says so. */
    expiresAt: Instant.nullable(),
  })
  .openapi('WebSession');
export type WebSession = z.infer<typeof WebSessionSchema>;

const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});

const REFUSALS = {
  403: errorResponse('Not asked by the browser app from its own address'),
  404: errorResponse('The browser app is off (CUSTOMER_WEB)'),
  429: errorResponse('Too many requests from this address'),
};
const UNAVAILABLE = errorResponse(
  'The sign-in service did not answer; the session is kept, try again',
);
const answered = {
  description: 'Signed in; the cookie that renews the session is set (HttpOnly)',
  content: { 'application/json': { schema: WebSessionSchema } },
};

openApiRegistry.registerPath({
  method: 'post',
  path: '/web-session',
  summary: 'Finish a sign-in in the browser app: exchange its code for a session (ADR-010)',
  description:
    'Implements SPK-UX-001 (changed, proposed by PA-23), §4.13, §4.14. The refresh token stays in a cookie no script can read.',
  tags: ['Identity'],
  security: [],
  request: { body: { content: { 'application/json': { schema: StartWebSessionBody } } } },
  responses: {
    200: answered,
    400: errorResponse('Validation failed'),
    401: errorResponse('The sign-in service refused the code; start the sign-in again'),
    ...REFUSALS,
    503: UNAVAILABLE,
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/web-session/renew',
  summary: 'Renew the session of the browser app from its cookie (ADR-010)',
  description: 'Implements SPK-UX-001 (changed, proposed by PA-23), §4.13, §4.14.',
  tags: ['Identity'],
  security: [],
  responses: {
    200: answered,
    401: errorResponse('Nobody is signed in in this browser, or the session ended'),
    ...REFUSALS,
    503: UNAVAILABLE,
  },
});
openApiRegistry.registerPath({
  method: 'delete',
  path: '/web-session',
  summary: 'Sign out of the browser app, here and at the sign-in service (ADR-010)',
  description: 'Implements SPK-UX-001 (changed, proposed by PA-23), §4.13, §4.14.',
  tags: ['Identity'],
  security: [],
  responses: {
    204: { description: 'Signed out; also when nobody was signed in' },
    ...REFUSALS,
  },
});
