// Types for scripts/check-customer-site.mjs, for its tests.
export declare function customerSiteHeaders(): Array<{ key: string; value: string }>;
export declare function checkCustomerSite(
  address: string,
  options?: { appLinks?: boolean },
): Promise<string[]>;
