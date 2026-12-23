import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { CurrencyCode, StaffRole, z, type StaffRole as StaffRoleName } from '@sportspark/contracts';

/**
 * The roles the first administrator gets unless `--admin-roles` names others: administration, plus
 * the managers whose work a pilot needs on day one (policies, programs, leagues, money). Everyone
 * else is added on the dashboard afterwards.
 */
export const DEFAULT_ADMINISTRATOR_ROLES: readonly StaffRoleName[] = [
  'system_administrator',
  'general_manager',
  'program_manager',
  'league_manager',
  'finance_operator',
];

/** An IANA time zone the runtime knows (SPK-SCHED-008). */
export function isTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

const Slug = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,99}$/, 'use lowercase letters, digits and "-" only');
const Name = z.string().trim().min(1).max(200);

/** What the first-run command creates, from flags or from a `--file` in the same shape. */
export const BootstrapInputSchema = z.strictObject({
  organization: z.strictObject({
    slug: Slug,
    name: Name,
    /** ISO 4217, upper case; omitted leaves it for the settings screen. */
    currency: CurrencyCode.optional(),
  }),
  facility: z.strictObject({
    slug: Slug,
    name: Name,
    timezone: z
      .string()
      .trim()
      .min(1)
      .refine(isTimezone, {
        message: 'is not an IANA time zone (for example America/Los_Angeles)',
      }),
    /** Street address, one to three lines, as people should read it. */
    addressLines: z.array(z.string().trim().min(1).max(200)).max(3).default([]),
  }),
  administrator: z
    .strictObject({
      givenName: z.string().trim().min(1).max(100),
      familyName: z.string().trim().min(1).max(100),
      email: z.email(),
      /** The provider's issuer; defaults to the AUTH_ISSUER the API runs with. */
      issuer: z.string().trim().min(1).max(500).optional(),
      /** The user's id at the identity provider (its user page shows it), the token's `sub`. */
      subject: z.string().trim().min(1).max(500),
      roles: z
        .array(StaffRole)
        .min(1)
        .refine((roles) => roles.includes('system_administrator'), {
          message: 'must include system_administrator',
        })
        .default([...DEFAULT_ADMINISTRATOR_ROLES]),
    })
    .optional(),
});
export type BootstrapInput = z.infer<typeof BootstrapInputSchema>;

export interface BootstrapOptions {
  /** Do everything, report it, then roll it all back. */
  dryRun: boolean;
  /** Correct the names, the address, the currency or the administrator's sign-in. */
  update: boolean;
  /** Allow a second organization, facility or administrator beside existing ones. */
  addOrganization: boolean;
  addFacility: boolean;
  addAdmin: boolean;
  /** Create the usual entitlement definitions and an eligibility draft. */
  starterRecords: boolean;
}

export interface BootstrapCommand {
  input: BootstrapInput;
  options: BootstrapOptions;
  json: boolean;
}

export const BOOTSTRAP_USAGE = `First-run setup: creates the organization, its facility and the first administrator.

  node dist/cli/bootstrap.js --org-slug <slug> --org-name <name> [--currency USD]
    --facility-slug <slug> --facility-name <name> --timezone <IANA zone>
    [--address-line <line>]...          up to three lines, in reading order
    --admin-given-name <name> --admin-family-name <name> --admin-email <email>
    --admin-subject <id>                the person's user id at the sign-in provider
    [--admin-issuer <issuer>]           default: AUTH_ISSUER
    [--admin-roles <role,role>]         default: ${DEFAULT_ADMINISTRATOR_ROLES.join(',')}
  node dist/cli/bootstrap.js --file <setup.json>   the same values as JSON

  --dry-run              show what would change and change nothing
  --update               correct names, address, currency or the administrator's sign-in
  --add-admin            add another administrator beside an existing one
  --add-facility         add another facility to the organization
  --add-organization     add another organization to this database
  --no-starter-records   skip the ready-made entitlement definitions and eligibility draft
  --json                 print the result as JSON

Run it after the migrations, with the same environment as the API. Running it again changes nothing.`;

/** A mistake in the command line or the file; the message is for the person at the terminal. */
export class BootstrapUsageError extends Error {}

/** The flag that sets each value, so a problem names what to type. */
const FLAG_OF: Record<string, string> = {
  'organization.slug': '--org-slug',
  'organization.name': '--org-name',
  'organization.currency': '--currency',
  'facility.slug': '--facility-slug',
  'facility.name': '--facility-name',
  'facility.timezone': '--timezone',
  'facility.addressLines': '--address-line',
  'administrator.givenName': '--admin-given-name',
  'administrator.familyName': '--admin-family-name',
  'administrator.email': '--admin-email',
  'administrator.issuer': '--admin-issuer',
  'administrator.subject': '--admin-subject',
  'administrator.roles': '--admin-roles',
};

export function parseBootstrapArguments(
  argv: readonly string[],
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): BootstrapCommand | 'help' {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv.filter((a) => a !== '--'),
      allowPositionals: false,
      options: {
        'org-slug': { type: 'string' },
        'org-name': { type: 'string' },
        currency: { type: 'string' },
        'facility-slug': { type: 'string' },
        'facility-name': { type: 'string' },
        timezone: { type: 'string' },
        'address-line': { type: 'string', multiple: true },
        'admin-given-name': { type: 'string' },
        'admin-family-name': { type: 'string' },
        'admin-email': { type: 'string' },
        'admin-issuer': { type: 'string' },
        'admin-subject': { type: 'string' },
        'admin-roles': { type: 'string' },
        file: { type: 'string' },
        'dry-run': { type: 'boolean', default: false },
        update: { type: 'boolean', default: false },
        'add-admin': { type: 'boolean', default: false },
        'add-facility': { type: 'boolean', default: false },
        'add-organization': { type: 'boolean', default: false },
        'no-starter-records': { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    }));
  } catch (error) {
    throw new BootstrapUsageError(error instanceof Error ? error.message : String(error));
  }
  if (values.help) return 'help';

  let raw: unknown;
  if (values.file) {
    const alone = [
      'org-slug',
      'org-name',
      'currency',
      'facility-slug',
      'facility-name',
      'timezone',
      'address-line',
      'admin-given-name',
      'admin-family-name',
      'admin-email',
      'admin-issuer',
      'admin-subject',
      'admin-roles',
    ] as const;
    const mixed = alone.filter((name) => values[name] !== undefined);
    if (mixed.length > 0) {
      throw new BootstrapUsageError(
        `--file holds every value; remove ${mixed.map((m) => `--${m}`).join(', ')}.`,
      );
    }
    try {
      raw = JSON.parse(readFile(values.file));
    } catch (error) {
      throw new BootstrapUsageError(
        `Could not read ${values.file}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    const defined = <T extends Record<string, unknown>>(object: T): T =>
      Object.fromEntries(Object.entries(object).filter(([, v]) => v !== undefined)) as T;
    const administrator = defined({
      givenName: values['admin-given-name'],
      familyName: values['admin-family-name'],
      email: values['admin-email'],
      issuer: values['admin-issuer'],
      subject: values['admin-subject'],
      roles: values['admin-roles']
        ?.split(',')
        .map((r) => r.trim())
        .filter((r) => r.length > 0),
    });
    raw = defined({
      organization: defined({
        slug: values['org-slug'],
        name: values['org-name'],
        currency: values.currency,
      }),
      facility: defined({
        slug: values['facility-slug'],
        name: values['facility-name'],
        timezone: values.timezone,
        addressLines: values['address-line'],
      }),
      administrator: Object.keys(administrator).length > 0 ? administrator : undefined,
    });
  }

  const parsed = BootstrapInputSchema.safeParse(raw);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const path = issue.path.map(String);
      const key = path.slice(0, 2).join('.');
      const label = values.file ? path.join('.') || 'the file' : (FLAG_OF[key] ?? path.join('.'));
      const missing = issue.code === 'invalid_type' && issue.input === undefined;
      return `  ${label}: ${missing ? 'is required' : issue.message}`;
    });
    throw new BootstrapUsageError(`The setup values are not complete:\n${problems.join('\n')}`);
  }
  return {
    input: parsed.data,
    options: {
      dryRun: values['dry-run'],
      update: values.update,
      addAdmin: values['add-admin'],
      addFacility: values['add-facility'],
      addOrganization: values['add-organization'],
      starterRecords: !values['no-starter-records'],
    },
    json: values.json,
  };
}
