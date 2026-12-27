import { ReadyResponse } from '@sportspark/contracts';

/**
 * `node dist/cli/ready.js`: asks the API in this container whether it is ready (GET /v1/ready) and
 * exits 0 when it may take traffic (`ready` or `degraded`), 1 when not. The container's health
 * check, and what a release reads before it sends traffic to a new build (§5.8, §5.11): it prints
 * one line, `<status> <version> <reasons>`.
 */
export async function readiness(url: string): Promise<{ ok: boolean; line: string }> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    const body = ReadyResponse.parse(await response.json());
    return {
      ok: response.status === 200,
      line: [body.status, body.version, body.reasons.join('; ')].join(' ').trim(),
    };
  } catch (error) {
    const reason = error instanceof Error ? (error.cause ?? error) : error;
    return { ok: false, line: `no_answer - ${String(reason)}` };
  }
}

if (require.main === module) {
  void readiness(`http://127.0.0.1:${process.env['PORT'] || 3000}/v1/ready`).then(
    ({ ok, line }) => {
      console.warn(line);
      process.exitCode = ok ? 0 : 1;
    },
  );
}
