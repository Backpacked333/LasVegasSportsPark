/**
 * Failure reports of the customer app on their way to the park's API (§5.11, SPK-UX-006,
 * `POST /v1/client-reports`). An app that fails may be closed a moment later or have no connection,
 * so a report is written to the phone first and sent from there: at once when it can be, otherwise
 * the next time the app starts. At most `CLIENT_REPORTS_PER_RUN` wait; the first ones are kept,
 * because they say what went wrong first.
 *
 * Each different failure is reported once per run, however often it repeats. Sending never goes
 * through the app's API client and never throws, so a report that cannot be sent is not itself
 * reported. What is written holds nothing about the person (`clientReport` masks it before).
 */
import {
  CLIENT_REPORTS_PER_RUN,
  clientReport,
  sameFailure,
  sendClientReport,
  type ClientReport,
  type FetchLike,
} from '@sportspark/api-client';
import * as SecureStore from 'expo-secure-store';
import type { AppConfig } from '../config/app-config';
import { consoleCrashReporter, type CrashReporter } from './crash-report';

export interface ReportQueueStore {
  /** The reports waiting, oldest first. Never throws. */
  load(): ClientReport[];
  /** Synchronous: the app may be gone right after. Never throws. */
  save(reports: readonly ClientReport[]): void;
}

const SLOT = 'sportspark.failure-report.';
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/** One entry per report: a single entry with all of them could be larger than a device keeps. */
export class SecureReportQueueStore implements ReportQueueStore {
  load(): ClientReport[] {
    const reports: ClientReport[] = [];
    try {
      for (let i = 0; i < CLIENT_REPORTS_PER_RUN; i += 1) {
        const stored = SecureStore.getItem(`${SLOT}${i}`, OPTIONS);
        if (!stored) break;
        reports.push(JSON.parse(stored) as ClientReport);
      }
    } catch {
      // An entry that cannot be read ends the list; it is written over by the next report.
    }
    return reports;
  }

  save(reports: readonly ClientReport[]): void {
    try {
      reports.forEach((report, i) =>
        SecureStore.setItem(`${SLOT}${i}`, JSON.stringify(report), OPTIONS),
      );
      // An empty entry ends the list (there is no synchronous delete).
      if (reports.length < CLIENT_REPORTS_PER_RUN) {
        SecureStore.setItem(`${SLOT}${reports.length}`, '', OPTIONS);
      }
    } catch {
      // The reports are still sent while the app runs.
    }
  }
}

/** Tests. */
export class MemoryReportQueueStore implements ReportQueueStore {
  constructor(public reports: readonly ClientReport[] = []) {}

  load(): ClientReport[] {
    return [...this.reports];
  }

  save(reports: readonly ClientReport[]): void {
    this.reports = [...reports];
  }
}

export function apiCrashReporter({
  config,
  store,
  route,
  fetch = (input, init) => globalThis.fetch(input, init),
}: {
  config: Pick<AppConfig, 'apiBaseUrl' | 'appVersion' | 'platform'>;
  store: ReportQueueStore;
  /** The open screen's route with its parameters by name (`navigation/RouteNote`). */
  route: () => string | null;
  fetch?: FetchLike;
}): Required<CrashReporter> {
  const waiting = store.load();
  const seen: ClientReport[] = [];
  let sending = false;

  const sendWaiting = async () => {
    if (sending) return;
    sending = true;
    try {
      while (waiting[0]) {
        if ((await sendClientReport(config.apiBaseUrl, waiting[0], fetch)) === 'later') return;
        waiting.shift();
        store.save(waiting);
      }
    } finally {
      sending = false;
    }
  };

  return {
    capture: (report) => {
      consoleCrashReporter.capture(report);
      const body = clientReport({
        app: 'customer',
        source: report.source,
        message: report.message,
        route: route(),
        appVersion: config.appVersion,
        platform: config.platform,
        correlationId: report.correlationId,
        fatal: report.fatal,
      });
      if (seen.length >= CLIENT_REPORTS_PER_RUN || seen.some((s) => sameFailure(s, body))) return;
      seen.push(body);
      if (waiting.length >= CLIENT_REPORTS_PER_RUN) return;
      waiting.push(body);
      store.save(waiting);
      void sendWaiting();
    },
    sendWaiting,
  };
}
