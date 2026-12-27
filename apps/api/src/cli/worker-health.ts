import { readFileSync } from 'node:fs';
import { createPgDatabase, explainConnectionError, readDatabaseConnection } from '@sportspark/db';
import { sql } from 'kysely';
import { loadConfig } from '../kernel/config';

/**
 * Health check of the worker container (§4.12, §5.11): `node dist/cli/worker-health.js`, run by the
 * container host beside the worker. The worker listens on no port, so its proof of life is the
 * work it finishes: a periodic job that succeeded after this container started and within
 * READY_WORKER_STALE_SECONDS. A worker that starts and then never works (a broken image, a
 * configuration it cannot run with) stays unhealthy, and a release waits for this before it
 * counts as done (deploy/release.sh).
 */
export interface WorkerActivity {
  /** Seconds since any periodic job succeeded (database clock); null when none ever did. */
  secondsSinceSuccess: number | null;
  /** Seconds this container's first process has been running. */
  upSeconds: number;
  staleSeconds: number;
}

/** Null when healthy, else why not. */
export function workerProblem(activity: WorkerActivity): string | null {
  const { secondsSinceSuccess: age, upSeconds, staleSeconds } = activity;
  if (age === null) return 'no periodic job has ever succeeded';
  if (age > upSeconds) {
    return `no periodic job has succeeded since this worker started ${Math.floor(upSeconds)}s ago`;
  }
  if (age > staleSeconds) return `no periodic job succeeded for ${age}s`;
  return null;
}

/** How long process 1 of this container has run, from the kernel's own clocks. */
export function containerUpSeconds(
  read: (file: string) => string = (file) => readFileSync(file, 'utf8'),
): number {
  const uptime = Number(read('/proc/uptime').split(' ')[0]);
  // The command name (field 2) may hold spaces; the start time is field 22, in 1/100 s.
  const stat = read('/proc/1/stat');
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return uptime - Number(fields[19]) / 100;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const { db, close } = createPgDatabase({
    ...readDatabaseConnection(process.env),
    max: 1,
    connectionTimeoutMs: 5_000,
    statementTimeoutMs: 5_000,
  });
  try {
    const { rows } = await sql<{ age: string | null }>`
      select extract(epoch from now() - max(last_succeeded_at))::bigint as age
      from periodic_job_leases
    `.execute(db);
    const age = rows[0]?.age ?? null;
    const problem = workerProblem({
      secondsSinceSuccess: age === null ? null : Math.max(0, Number(age)),
      upSeconds: containerUpSeconds(),
      staleSeconds: config.READY_WORKER_STALE_SECONDS,
    });
    if (problem) {
      console.error(`unhealthy: ${problem}`);
      process.exitCode = 1;
    }
  } finally {
    await close();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`unhealthy: ${explainConnectionError(error) ?? reason}`);
    process.exit(1);
  });
}
