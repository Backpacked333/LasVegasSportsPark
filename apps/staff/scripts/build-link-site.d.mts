type Env = Readonly<Record<string, string | undefined>>;

export function linkSiteProblems(env: Env): string[];
export function appleAppSiteAssociation(env: Env): {
  applinks: { details: { appIDs: string[]; components: Record<string, string>[] }[] };
} | null;
export function androidAssetLinks(env: Env):
  | {
      relation: string[];
      target: { namespace: string; package_name: string; sha256_cert_fingerprints: string[] };
    }[]
  | null;
export function page(env: Env): string;
export function deletionPage(env: Env): string;
export function buildLinkSite(outDir: string, env: Env): string[];
