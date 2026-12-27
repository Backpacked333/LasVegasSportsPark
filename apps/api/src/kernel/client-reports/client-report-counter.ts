import { Injectable } from '@nestjs/common';
import type { ClientReport } from '@sportspark/contracts';

type Key = `${ClientReport['app']}|${ClientReport['source']}`;

/** Every series from the start, so the first failure is seen as a rise and not as a new line. */
const KEYS: readonly Key[] = [
  'customer|render',
  'customer|global',
  'staff|render',
  'staff|window_error',
  'staff|unhandled_rejection',
];

/**
 * How many failure reports this process took since it started (§5.11), by app and source: a rise is
 * worth an alert, the log lines say what failed. Kept in memory, so each API instance has its own
 * count and a restart begins again at 0, as a scraper expects of a counter.
 */
@Injectable()
export class ClientReportCounter {
  private readonly counts = new Map<Key, number>(KEYS.map((key) => [key, 0]));

  add({ app, source }: Pick<ClientReport, 'app' | 'source'>): void {
    const key: Key = `${app}|${source}`;
    this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
  }

  toPrometheusText(): string {
    const name = 'sportspark_client_reports_total';
    const lines = [...this.counts].map(([key, count]) => {
      const [app, source] = key.split('|');
      return `${name}{app="${app}",source="${source}"} ${count}`;
    });
    return [
      `# HELP ${name} Failures the customer app and the staff site reported to this process`,
      `# TYPE ${name} counter`,
      ...lines,
      '',
    ].join('\n');
  }
}
