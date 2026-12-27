// Types for scripts/check-test-parts.mjs, for its tests.
export type Lane = 'pglite' | 'postgres' | 'mobile';
export declare const LANES: readonly Lane[];
export declare function expectedFiles(cwd?: string): Record<Lane, string[]>;
export interface PartResult {
  success?: boolean;
  numPassedTests?: number;
  testResults?: Array<{ name: string }>;
}
export declare function partProblems(
  expected: Record<Lane, readonly string[]>,
  parts: ReadonlyArray<{ name: string; result: PartResult }>,
  cwd?: string,
): string[];
