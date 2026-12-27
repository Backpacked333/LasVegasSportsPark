import { loadConfig } from '../kernel/config';

/**
 * `node dist/cli/check-config.js`: reads the configuration as the API and the worker will and
 * exits 2 with what must be corrected, before a release changes anything (§4.14, §5.2). It prints
 * the names of settings and never a value.
 */
if (require.main === module) {
  try {
    const config = loadConfig();
    console.warn(
      `configuration accepted (NODE_ENV=${config.NODE_ENV}, build ${config.APP_VERSION})`,
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
