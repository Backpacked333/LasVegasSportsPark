/**
 * Telling the park that this app failed (§5.11, SPK-UX-006): `POST /v1/client-reports`, sent on its
 * own and never through the API client. It carries no bearer token and nothing about the person
 * (§4.14), a refusal is not an error of the app, and it can therefore never report itself.
 */
import type { FetchLike } from './client';
import type { Schema } from './types';

export type ClientReport = Schema<'ClientReport'>;

/** The longest message and route a report may hold (`ClientReportSchema` in packages/contracts). */
export const CLIENT_REPORT_MESSAGE_MAX = 500;
const CLIENT_REPORT_ROUTE_MAX = 200;
/** The most a build sends each time it runs: the first failures say what is wrong. */
export const CLIENT_REPORTS_PER_RUN = 20;

/** The most of a failure's text that is read: some hold a whole file, and a phone waits for this. */
const READ_MAX = 2_000;

/**
 * Takes out of a failure's text what can point at a person or open a record. The same reading as
 * `maskFailureText` in packages/contracts, which the API applies again before it logs; the client
 * keeps no runtime dependency on that package, so `contract-drift.spec.ts` keeps the two equal.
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

/** A report the API accepts, from what an app knows about a failure. */
export function clientReport(input: ClientReport): ClientReport {
  const route = input.route === null ? '' : maskFailureText(input.route, CLIENT_REPORT_ROUTE_MAX);
  return {
    app: input.app,
    source: input.source,
    message: maskFailureText(input.message) || 'No message',
    route: route || null,
    appVersion: /^[0-9A-Za-z.+-]{1,40}$/u.test(input.appVersion) ? input.appVersion : '0.0.0',
    platform: input.platform,
    correlationId:
      input.correlationId && /^[A-Za-z0-9._:-]{8,128}$/u.test(input.correlationId)
        ? input.correlationId
        : null,
    fatal: input.fatal,
  };
}

/** Whether two reports say the same thing went wrong in the same place. */
export function sameFailure(a: ClientReport, b: ClientReport): boolean {
  return a.source === b.source && a.message === b.message && a.route === b.route;
}

/**
 * Sends one report. `sent`: the API took it, or refused it for good, so there is nothing to keep.
 * `later`: no connection, too many from this address, or a failing API. Never throws.
 */
export async function sendClientReport(
  baseUrl: string,
  report: ClientReport,
  fetchImpl: FetchLike,
  options: { keepalive?: boolean } = {},
): Promise<'sent' | 'later'> {
  try {
    const response = await fetchImpl(`${baseUrl.replace(/\/+$/u, '')}/client-reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(report),
      credentials: 'omit',
      ...options,
    });
    return response.status === 429 || response.status >= 500 ? 'later' : 'sent';
  } catch {
    return 'later';
  }
}
