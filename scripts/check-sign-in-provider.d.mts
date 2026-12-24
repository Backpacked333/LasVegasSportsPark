// Types for scripts/check-sign-in-provider.mjs, for its tests.
export declare function checkProvider(
  given: {
    issuer: string;
    jwks?: string;
    audience?: string;
    key?: string;
    page?: string;
    appClient?: string;
    secondStep?: string;
    email?: string;
    password?: string;
  },
  fetchImpl?: typeof fetch,
): Promise<{ wrong: string[]; open: string[] }>;
