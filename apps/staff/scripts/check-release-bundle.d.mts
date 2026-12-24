// Types for check-release-bundle.mjs, for its tests.
export declare function settingsProblems(env: Record<string, string | undefined>): string[];
export declare function pageProblems(
  dir: string,
  env: Record<string, string | undefined>,
): string[];
export declare function bundleProblems(dir: string, options?: { staging?: boolean }): string[];
