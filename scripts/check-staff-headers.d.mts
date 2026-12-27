// Types for scripts/check-staff-headers.mjs, for its tests.
export declare function requiredHeaders(file?: URL): Array<{ key: string; value: string }>;
export declare function checkSite(
  address: string,
  options?: {
    api?: boolean;
    appLinks?: boolean;
    browserApp?: string | null;
    headers?: Array<{ key: string; value: string }>;
  },
): Promise<string[]>;
export declare function pageProblems(html: string): string[];
