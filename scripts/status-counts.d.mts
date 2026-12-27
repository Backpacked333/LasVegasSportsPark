// Types for scripts/status-counts.mjs, for its tests.
export declare function statusCounts(): {
  migrations: number;
  newestMigration: string | undefined;
  actions: number;
  testFiles: number;
};
export declare function statedMigrationCounts(text: string): number[];
