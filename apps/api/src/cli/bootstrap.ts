import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { migrationStatus } from '@sportspark/db';
import { AppModule } from '../app.module';
import { closeDatabase, loadConfig, openDatabase } from '../kernel';
import {
  BOOTSTRAP_USAGE,
  BootstrapUsageError,
  parseBootstrapArguments,
  type BootstrapCommand,
} from './bootstrap-input';
import { bootstrapOrganization, BootstrapRefused, type BootstrapResult } from './bootstrap.service';

/**
 * First-run setup of a deployment (§4.1, §5.7; docs/deploy/production.md): the organization, its
 * facility and the first administrator. Shipped in the image; run once after the migrations, with
 * the API's own environment (`BOOTSTRAP_USAGE`). Exit codes: 0 done, 1 failed, 2 wrong usage or
 * refused (nothing written).
 */
async function main(argv: readonly string[]): Promise<number> {
  let command: BootstrapCommand | 'help';
  try {
    command = parseBootstrapArguments(argv);
  } catch (error) {
    if (!(error instanceof BootstrapUsageError)) throw error;
    console.error(`${error.message}\n\nRun with --help to see every option.`);
    return 2;
  }
  if (command === 'help') {
    print(BOOTSTRAP_USAGE);
    return 0;
  }
  const config = loadConfig();
  const { db } = await openDatabase(config);
  try {
    const schema = await migrationStatus(db);
    if (!schema.current) {
      console.error(
        `The database schema does not match this build (${schema.pending.length} migrations not applied). Run the migrations first: node /app/packages/db/dist/cli/migrate.js`,
      );
      return 2;
    }
    const app = await NestFactory.createApplicationContext(
      AppModule.forRoot({ config, database: db }),
      // The container's own start-up warnings say nothing about this command.
      { logger: ['error'] },
    );
    try {
      const result = await bootstrapOrganization(app, command.input, command.options);
      print(command.json ? JSON.stringify(result, null, 2) : describe(result));
      return 0;
    } catch (error) {
      if (!(error instanceof BootstrapRefused)) throw error;
      console.error(`${error.message}\nNothing was changed.`);
      return 2;
    } finally {
      await app.close();
    }
  } finally {
    await closeDatabase(db);
  }
}

function print(text: string): void {
  process.stdout.write(`${text}\n`);
}

const VERB = {
  create: { done: 'Created', dry: 'Would create' },
  update: { done: 'Updated', dry: 'Would update' },
  keep: { done: 'Kept', dry: 'Would keep' },
  differs: { done: 'Different', dry: 'Different' },
} as const;

function describe(result: BootstrapResult): string {
  const lines = result.steps.map(
    (s) => `${VERB[s.action][result.dryRun ? 'dry' : 'done'].padEnd(13)} ${s.item}: ${s.detail}`,
  );
  if (result.steps.some((s) => s.action === 'differs')) {
    lines.push('', 'Pass --update to apply the differences.');
  }
  lines.push(
    '',
    result.dryRun
      ? 'Dry run: nothing was changed.'
      : 'Done. Sign in to the staff dashboard as the administrator, then continue under Administration.',
  );
  return lines.join('\n');
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  },
);
