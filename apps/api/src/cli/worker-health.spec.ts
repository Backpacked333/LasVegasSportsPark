import { describe, expect, it } from 'vitest';
import { containerUpSeconds, workerProblem } from './worker-health';

describe('§4.12 / §5.11 worker container health', () => {
  it('is healthy only when a periodic job succeeded since the container started, and recently', () => {
    const at = (secondsSinceSuccess: number | null, upSeconds: number) =>
      workerProblem({ secondsSinceSuccess, upSeconds, staleSeconds: 900 });
    expect(at(null, 30)).toMatch(/has ever succeeded/);
    // The worker before this one did that work.
    expect(at(45, 30)).toMatch(/since this worker started 30s ago/);
    expect(at(10, 30)).toBeNull();
    expect(at(900, 5000)).toBeNull();
    expect(at(901, 5000)).toMatch(/succeeded for 901s/);
  });

  it('reads the container start from the process table, whatever the command is called', () => {
    const stat = `1 (node (worker) x) S 0 1 1 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 11 0 250000 1 2`;
    expect(containerUpSeconds((f) => (f === '/proc/uptime' ? '2600.50 9.9\n' : stat))).toBeCloseTo(
      100.5,
    );
  });
});
