import { execFileSync } from 'node:child_process';

/**
 * The build a command of this package runs as, for the records it writes (§5.8 rollback evidence,
 * SPK-AT-028): the release name or commit of the image, else the commit of the checkout it runs
 * from, with `-dirty` when files were changed since. Empty values and the image's `unknown`
 * placeholder count as unset (as `buildVersion` in the API's config does); null when nobody can say.
 */
export function runningBuild(
  env: NodeJS.ProcessEnv = process.env,
  directory: string = __dirname,
): string | null {
  const named = [env['APP_VERSION'], env['SOURCE_COMMIT']].map((v) => v?.trim() ?? '');
  return named.find((v) => v !== '' && v !== 'unknown') ?? checkoutCommit(directory);
}

function checkoutCommit(directory: string): string | null {
  try {
    const described = execFileSync(
      'git',
      ['describe', '--always', '--dirty', '--abbrev=40', '--match=no-tag-is-a-build'],
      { cwd: directory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 },
    ).trim();
    return /^[0-9a-f]{40}(-dirty)?$/.test(described) ? described : null;
  } catch {
    // An image has neither git nor a checkout.
    return null;
  }
}
