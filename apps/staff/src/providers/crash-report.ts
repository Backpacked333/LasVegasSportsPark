/**
 * Where an unexpected client failure is reported (§5.11 observability, SPK-UX-006): to the park's
 * own API (`apiCrashReporter`), which writes one log line and counts it. A development server
 * writes to the console only, tests use the memory adapter, and a hosted crash reporter can plug in
 * here later (DEC-021 covers monitoring). A report carries the error and where it happened, never
 * form contents or records (§4.14: no child data in logs).
 */
import {
  ApiError,
  CLIENT_REPORTS_PER_RUN,
  clientReport,
  sameFailure,
  sendClientReport,
  type ClientReport,
  type FetchLike,
} from '@sportspark/api-client';

export type CrashSource = 'render' | 'window_error' | 'unhandled_rejection';

export interface CrashReport {
  source: CrashSource;
  message: string;
  /** The API correlation id when the failure was an API answer (§4.10). */
  correlationId: string | null;
  /** The route path where it happened (no query string, which can carry search terms). */
  path: string | null;
  at: Date;
}

export interface CrashReporter {
  capture(report: CrashReport): void;
}

export const consoleCrashReporter: CrashReporter = {
  capture: (report) => {
    console.error(
      `[crash] ${report.source} at ${report.path ?? 'unknown'}: ${report.message}` +
        (report.correlationId ? ` (correlation ${report.correlationId})` : ''),
    );
  },
};

/** A browser's note that a layout took a second pass; it says nothing failed. */
const HARMLESS = /^ResizeObserver loop/u;

/**
 * Sends each different failure once per page load to `POST /v1/client-reports`, at most
 * `CLIENT_REPORTS_PER_RUN` of them, with `keepalive` so that a page being left still sends. Record
 * ids are taken out of the path and the message. Whatever the API answers is ignored: a report that
 * does not arrive is not a failure of the dashboard, and is never reported in turn.
 */
export function apiCrashReporter({
  apiBaseUrl,
  appVersion,
  fetch = (input, init) => globalThis.fetch(input, init),
}: {
  apiBaseUrl: string;
  appVersion: string;
  fetch?: FetchLike;
}): CrashReporter {
  const sent: ClientReport[] = [];
  return {
    capture: (report) => {
      consoleCrashReporter.capture(report);
      if (HARMLESS.test(report.message)) return;
      const body = clientReport({
        app: 'staff',
        source: report.source,
        message: report.message,
        route: report.path,
        appVersion,
        platform: 'web',
        correlationId: report.correlationId,
        fatal: false,
      });
      if (sent.length >= CLIENT_REPORTS_PER_RUN || sent.some((s) => sameFailure(s, body))) return;
      sent.push(body);
      void sendClientReport(apiBaseUrl, body, fetch, { keepalive: true });
    },
  };
}

export class MemoryCrashReporter implements CrashReporter {
  readonly reports: CrashReport[] = [];
  capture(report: CrashReport): void {
    this.reports.push(report);
  }
}

/**
 * An API answer is described by its code and correlation id only: the API's own log has the rest, and
 * its words may name a person.
 */
export function describeFailure(error: unknown): { message: string; correlationId: string | null } {
  if (error instanceof ApiError) return { message: error.code, correlationId: error.correlationId };
  if (error instanceof Error) return { message: error.message, correlationId: null };
  return { message: String(error), correlationId: null };
}

/**
 * Reports failures nothing else caught: script errors and promise rejections no code handled.
 * Returns the function that removes the listeners.
 */
export function installGlobalCrashHandlers(
  target: Pick<Window, 'addEventListener' | 'removeEventListener' | 'location'>,
  reporter: CrashReporter,
  now: () => Date,
): () => void {
  const onError = (event: ErrorEvent) => {
    reporter.capture({
      source: 'window_error',
      ...describeFailure(event.error ?? event.message),
      path: target.location.pathname,
      at: now(),
    });
  };
  const onRejection = (event: PromiseRejectionEvent) => {
    reporter.capture({
      source: 'unhandled_rejection',
      ...describeFailure(event.reason),
      path: target.location.pathname,
      at: now(),
    });
  };
  target.addEventListener('error', onError);
  target.addEventListener('unhandledrejection', onRejection);
  return () => {
    target.removeEventListener('error', onError);
    target.removeEventListener('unhandledrejection', onRejection);
  };
}
