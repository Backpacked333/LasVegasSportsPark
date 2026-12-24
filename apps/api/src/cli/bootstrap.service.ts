import type { INestApplicationContext } from '@nestjs/common';
import {
  newId,
  systemPrincipal,
  type EntitlementKind,
  type EquivalenceScope,
  type Principal,
} from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { sql } from 'kysely';
import {
  APP_CONFIG,
  AuditWriter,
  CLOCK,
  Outbox,
  OrganizationDefaultCurrencySet,
  UnitOfWork,
  type AppConfig,
  type Clock,
  type Trx,
} from '../kernel';
import { addressOf } from '../kernel/facilities/facility-settings.service';
import { EntitlementDefinitionsService, PoliciesService } from '../modules/catalog';
import { AccountsService, PeopleService, StaffMembershipsService } from '../modules/identity';
import { EventsService } from '../modules/scheduling';
import type { BootstrapInput, BootstrapOptions } from './bootstrap-input';

/**
 * First-run setup (§2.1, §4.14, §5.7): the organization, its facility and the first system
 * administrator of an empty, migrated database, in one transaction. It is the only production
 * path that creates them: no endpoint does, because nobody can sign in before it ran. The
 * organization and facility rows are kernel tables written here; people, accounts, staff
 * memberships, entitlement definitions and policy drafts go through their modules' services with
 * the system principal `kernel.bootstrap`, so every record has its audit entry.
 *
 * Safe to run again: each step looks for what an earlier run made (the slugs, the account's issuer
 * and subject, the names of the starter records) and reports it as kept. A difference is reported
 * and changed only with `update`.
 */
export type BootstrapAction = 'create' | 'keep' | 'update' | 'differs';

export interface BootstrapStep {
  action: BootstrapAction;
  item: string;
  detail: string;
}

export interface BootstrapResult {
  dryRun: boolean;
  organization: { id: string; slug: string };
  facility: { id: string; slug: string; timezone: string };
  administrator: { personId: string; accountId: string } | null;
  steps: BootstrapStep[];
}

/** The command cannot go on as asked; nothing was written. The message says what to do. */
export class BootstrapRefused extends Error {}

/** Rolls a finished dry run back. */
class DryRunFinished extends Error {
  constructor(readonly result: BootstrapResult) {
    super('dry run');
  }
}

const BOOTSTRAP_LOCK_KEY = 412_058_134;

const STARTER_DEFINITIONS: ReadonlyArray<{
  name: string;
  description: string;
  kind: EntitlementKind;
  scope: Record<string, unknown>;
  equivalenceScope: EquivalenceScope;
}> = [
  {
    name: 'A place in a class or camp',
    description: 'One child or adult, every session of the program they register for.',
    kind: 'seat',
    scope: { sessionsIncluded: 'all' },
    equivalenceScope: 'offering',
  },
  {
    name: 'A team place in a league',
    description: 'One team, for the season it registers for.',
    kind: 'team_entry',
    scope: {},
    equivalenceScope: 'offering',
  },
];

/** A draft only: a person approves it on the Policies screen (§4.4). */
const STARTER_ELIGIBILITY = {
  kind: 'eligibility',
  key: 'open-to-age-band',
  title: 'Open to everyone in the age range',
  content: {
    text: 'Anyone in the age range of the program may register.',
    requiresApproval: false,
  },
} as const;

export async function bootstrapOrganization(
  app: INestApplicationContext,
  input: BootstrapInput,
  options: BootstrapOptions,
): Promise<BootstrapResult> {
  try {
    return await app.get(UnitOfWork).run(async ({ trx }) => {
      // Two operators, or a repeated deploy job, run one after the other.
      await sql`select pg_advisory_xact_lock(${BOOTSTRAP_LOCK_KEY})`.execute(trx);
      const run = new BootstrapRun(app, trx, input, options);
      const result = await run.execute();
      if (options.dryRun) throw new DryRunFinished(result);
      return result;
    });
  } catch (error) {
    if (error instanceof DryRunFinished) return error.result;
    throw error;
  }
}

class BootstrapRun {
  private readonly steps: BootstrapStep[] = [];

  constructor(
    private readonly app: INestApplicationContext,
    private readonly trx: Trx,
    private readonly input: BootstrapInput,
    private readonly options: BootstrapOptions,
  ) {}

  async execute(): Promise<BootstrapResult> {
    const organizationId = await this.organization();
    const facility = await this.facility(organizationId);
    const administrator = await this.administrator(organizationId);
    if (this.options.starterRecords) await this.starterRecords(organizationId);
    return {
      dryRun: this.options.dryRun,
      organization: { id: organizationId, slug: this.input.organization.slug },
      facility,
      administrator,
      steps: this.steps,
    };
  }

  private step(action: BootstrapAction, item: string, detail: string): void {
    this.steps.push({ action, item, detail });
  }

  private system(organizationId: string): Principal {
    return systemPrincipal(organizationId, 'kernel.bootstrap');
  }

  private async record(
    organizationId: string,
    entry: {
      action: string;
      targetType: string;
      targetId: string;
      beforeRevision?: number;
      afterRevision: number;
      details: Record<string, unknown>;
    },
  ): Promise<void> {
    await this.app.get(AuditWriter).record(this.trx, {
      organizationId,
      actor: this.system(organizationId),
      reason: 'First-run setup command',
      correlationId: null,
      ...entry,
    });
  }

  private async organization(): Promise<string> {
    const { slug, name, currency } = this.input.organization;
    const existing = await this.trx
      .selectFrom('organizations')
      .select(['id', 'name', 'status', 'default_currency', 'revision'])
      .where('slug', '=', slug)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      const others = await this.trx
        .selectFrom('organizations')
        .select('slug')
        .orderBy('created_at')
        .limit(5)
        .execute();
      if (others.length > 0 && !this.options.addOrganization) {
        throw new BootstrapRefused(
          `This database already has the organization ${others.map((o) => `"${o.slug}"`).join(', ')}, not "${slug}". Check --org-slug, or pass --add-organization to create a second organization.`,
        );
      }
      const id = newId();
      await this.trx
        .insertInto('organizations')
        .values({ id, slug, name, default_currency: currency ?? null })
        .execute();
      await this.record(id, {
        action: 'core.organization_created',
        targetType: 'organization',
        targetId: id,
        afterRevision: 1,
        details: { slug, name, defaultCurrency: currency ?? null },
      });
      if (currency) await this.announceCurrency(id, currency, null);
      this.step('create', 'Organization', `${name} (${slug})${currency ? `, ${currency}` : ''}`);
      return id;
    }
    if (existing.status !== 'active') {
      throw new BootstrapRefused(`The organization "${slug}" is ${existing.status}.`);
    }
    const changes: Record<string, { from: string | null; to: string }> = {};
    if (existing.name !== name) changes['name'] = { from: existing.name, to: name };
    if (currency && existing.default_currency !== currency) {
      changes['defaultCurrency'] = { from: existing.default_currency, to: currency };
    }
    if (Object.keys(changes).length === 0) {
      this.step('keep', 'Organization', `${name} (${slug})`);
      return existing.id;
    }
    if (!this.options.update) {
      this.step('differs', 'Organization', `${describeChanges(changes)}; kept as it is`);
      return existing.id;
    }
    const revision = existing.revision + 1;
    await this.trx
      .updateTable('organizations')
      .set({ name, ...(currency ? { default_currency: currency } : {}), revision })
      .where('id', '=', existing.id)
      .where('revision', '=', existing.revision)
      .executeTakeFirstOrThrow();
    await this.record(existing.id, {
      action: 'core.organization_updated',
      targetType: 'organization',
      targetId: existing.id,
      beforeRevision: existing.revision,
      afterRevision: revision,
      details: { changes },
    });
    if (currency && changes['defaultCurrency']) {
      await this.announceCurrency(existing.id, currency, existing.default_currency);
    }
    this.step('update', 'Organization', describeChanges(changes));
    return existing.id;
  }

  private async announceCurrency(
    organizationId: string,
    defaultCurrency: string,
    previousCurrency: string | null,
  ): Promise<void> {
    await this.app.get(Outbox).enqueue(this.trx, OrganizationDefaultCurrencySet, {
      organizationId,
      aggregateType: 'organization',
      aggregateId: organizationId,
      payload: { defaultCurrency, previousCurrency },
      correlationId: null,
    });
  }

  private async facility(
    organizationId: string,
  ): Promise<{ id: string; slug: string; timezone: string }> {
    const { slug, name, timezone, addressLines } = this.input.facility;
    const address = addressOf(addressLines);
    const existing = await this.trx
      .selectFrom('facilities')
      .select(['id', 'name', 'timezone', 'address', 'status', 'revision'])
      .where('organization_id', '=', organizationId)
      .where('slug', '=', slug)
      .forUpdate()
      .executeTakeFirst();
    if (!existing) {
      const others = await this.trx
        .selectFrom('facilities')
        .select('slug')
        .where('organization_id', '=', organizationId)
        .orderBy('created_at')
        .limit(5)
        .execute();
      if (others.length > 0 && !this.options.addFacility) {
        throw new BootstrapRefused(
          `The organization already has the facility ${others.map((f) => `"${f.slug}"`).join(', ')}, not "${slug}". Check --facility-slug, or pass --add-facility to create another facility.`,
        );
      }
      const id = newId();
      await this.trx
        .insertInto('facilities')
        .values({
          id,
          organization_id: organizationId,
          slug,
          name,
          timezone,
          address: address ? json(address) : null,
        })
        .execute();
      await this.record(organizationId, {
        action: 'core.facility_created',
        targetType: 'facility',
        targetId: id,
        afterRevision: 1,
        details: { slug, name, timezone, address },
      });
      this.step(
        'create',
        'Facility',
        [`${name} (${slug})`, timezone, ...addressLines].join(', ') +
          (address ? '' : '; no address given, so directions search for the name'),
      );
      return { id, slug, timezone };
    }
    const changes: Record<string, { from: string | null; to: string }> = {};
    if (existing.name !== name) changes['name'] = { from: existing.name, to: name };
    const storedAddress = addressText(existing.address);
    if (address && storedAddress !== addressText(address)) {
      changes['address'] = { from: storedAddress, to: addressText(address)! };
    }
    if (existing.timezone !== timezone) {
      changes['timezone'] = { from: existing.timezone, to: timezone };
    }
    if (Object.keys(changes).length === 0) {
      this.step('keep', 'Facility', `${name} (${slug}), ${existing.timezone}`);
      return { id: existing.id, slug, timezone: existing.timezone };
    }
    if (!this.options.update) {
      this.step('differs', 'Facility', `${describeChanges(changes)}; kept as it is`);
      return { id: existing.id, slug, timezone: existing.timezone };
    }
    if (
      changes['timezone'] &&
      (await this.app.get(EventsService).facilityHasEvents(this.trx, organizationId, existing.id))
    ) {
      // SPK-SCHED-008: every scheduled activity was placed in the zone it has now.
      throw new BootstrapRefused(
        `The time zone of "${slug}" is ${existing.timezone} and activities are already scheduled in it, so it cannot change to ${timezone}.`,
      );
    }
    const revision = existing.revision + 1;
    await this.trx
      .updateTable('facilities')
      .set({ name, timezone, ...(address ? { address: json(address) } : {}), revision })
      .where('organization_id', '=', organizationId)
      .where('id', '=', existing.id)
      .where('revision', '=', existing.revision)
      .executeTakeFirstOrThrow();
    await this.record(organizationId, {
      action: 'core.facility_updated',
      targetType: 'facility',
      targetId: existing.id,
      beforeRevision: existing.revision,
      afterRevision: revision,
      details: { changes },
    });
    this.step('update', 'Facility', describeChanges(changes));
    return { id: existing.id, slug, timezone };
  }

  private async administrator(
    organizationId: string,
  ): Promise<{ personId: string; accountId: string } | null> {
    const accounts = this.app.get(AccountsService);
    const people = this.app.get(PeopleService);
    const memberships = this.app.get(StaffMembershipsService);
    const system = this.system(organizationId);
    const wanted = this.input.administrator;
    const administrators = await memberships.staffWithRole(
      organizationId,
      'system_administrator',
      null,
      this.trx,
    );
    if (!wanted) {
      if (administrators.length === 0) {
        throw new BootstrapRefused(
          'Nobody can administer this organization yet. Give the first administrator: --admin-given-name, --admin-family-name, --admin-email and --admin-subject.',
        );
      }
      this.step('keep', 'Administrator', `${administrators.length} in place`);
      return null;
    }
    const issuer = this.issuer(wanted.issuer);
    const identity = { issuer, subject: wanted.subject };
    const label = `${wanted.givenName} ${wanted.familyName} <${wanted.email}>`;
    const account = await accounts.findByIdentity(this.trx, identity);
    if (account && account.organizationId !== organizationId) {
      throw new BootstrapRefused('This sign-in already belongs to another organization.');
    }
    if (account && (account.status !== 'active' || !account.personId)) {
      throw new BootstrapRefused(
        'This sign-in exists but is disabled or belongs to nobody, so it cannot be the administrator.',
      );
    }

    if (account?.personId && administrators.includes(account.personId)) {
      await this.knownAdministrator(organizationId, account.personId, wanted);
      return { personId: account.personId, accountId: account.id };
    }

    // The same administrator under another sign-in: the first run had a wrong subject.
    const sameEmail = await people.peopleWithEmail(
      this.trx,
      organizationId,
      administrators,
      wanted.email,
    );
    if (!account && sameEmail.length === 1) {
      const [known] = (await accounts.listForPeople(this.trx, organizationId, sameEmail)).filter(
        (a) => a.status === 'active',
      );
      if (known) {
        if (!this.options.update) {
          throw new BootstrapRefused(
            `${wanted.email} is already an administrator but signs in with the id "${known.subject}". Pass --update to change it to "${wanted.subject}".`,
          );
        }
        await accounts.relinkAccount(
          system,
          known.id,
          {
            ...identity,
            expectedRevision: known.revision,
            reason: 'First-run setup command: corrected the sign-in of the administrator',
          },
          null,
        );
        this.step('update', 'Administrator', `${label} now signs in with the id ${wanted.subject}`);
        return { personId: known.personId!, accountId: known.id };
      }
    }

    if (administrators.length > 0 && !this.options.addAdmin) {
      throw new BootstrapRefused(
        `The organization already has ${administrators.length === 1 ? 'an administrator' : `${administrators.length} administrators`}. They add more people under Administration, Accounts and roles; pass --add-admin only if none of them can sign in.`,
      );
    }

    let personId: string;
    let accountId: string;
    let who = label;
    if (account?.personId) {
      // They registered in an app first: the same person becomes staff.
      personId = account.personId;
      accountId = account.id;
      const has = await people.peopleWithEmail(this.trx, organizationId, [personId], wanted.email);
      if (has.length === 0) {
        await people.addContactPoint(
          system,
          personId,
          { kind: 'email', value: wanted.email, isPrimary: false, verified: true },
          null,
        );
      }
      // Whose sign-in it is, not who the command line says: a mistyped id would hand the
      // organization to somebody else.
      const { givenName, familyName } = await people.detail(this.trx, organizationId, personId);
      who = `${givenName} ${familyName} <${wanted.email}>, who already has this sign-in`;
    } else {
      const person = await people.createPerson(
        system,
        {
          kind: 'adult',
          givenName: wanted.givenName,
          familyName: wanted.familyName,
          contactPoints: [{ kind: 'email', value: wanted.email, isPrimary: true, verified: true }],
        },
        null,
      );
      personId = person.id;
      accountId = (await accounts.createAccount(system, { ...identity, personId }, null)).id;
    }
    await memberships.create(
      system,
      {
        personId,
        roles: [...new Set(wanted.roles)],
        facilityIds: [],
        reason: 'First-run setup command',
        policyReferences: [],
      },
      null,
    );
    this.step('create', 'Administrator', `${who}, with the roles ${wanted.roles.join(', ')}`);
    return { personId, accountId };
  }

  /**
   * The administrator of an earlier run: what is stored is compared with what was asked for, like
   * the organization and the facility. Roles are the dashboard's (Accounts and roles), so the
   * ones held now are printed and never changed here.
   */
  private async knownAdministrator(
    organizationId: string,
    personId: string,
    wanted: NonNullable<BootstrapInput['administrator']>,
  ): Promise<void> {
    const people = this.app.get(PeopleService);
    const system = this.system(organizationId);
    const person = await people.detail(this.trx, organizationId, personId);
    const emails = person.contactPoints.filter((c) => c.kind === 'email');
    const email = (emails.find((c) => c.isPrimary) ?? emails[0])?.value ?? null;
    const name = `${person.givenName} ${person.familyName}`;
    const wantedName = `${wanted.givenName} ${wanted.familyName}`;
    const changes: Record<string, { from: string | null; to: string }> = {};
    if (name !== wantedName) changes['name'] = { from: name, to: wantedName };
    if (!emails.some((c) => c.value.toLowerCase() === wanted.email.toLowerCase())) {
      changes['email'] = { from: email, to: wanted.email };
    }
    if (Object.keys(changes).length === 0) {
      const held = await this.app
        .get(StaffMembershipsService)
        .listForPerson(organizationId, personId);
      const roles = [
        ...new Set(held.filter((m) => m.status === 'active').flatMap((m) => m.roles)),
      ].sort();
      this.step(
        'keep',
        'Administrator',
        `${name}${email ? ` <${email}>` : ''}, with the roles ${roles.join(', ')}`,
      );
      return;
    }
    if (!this.options.update) {
      this.step('differs', 'Administrator', `${describeChanges(changes)}; kept as it is`);
      return;
    }
    if (changes['email']) {
      await people.addContactPoint(
        system,
        personId,
        { kind: 'email', value: wanted.email, isPrimary: true, verified: true },
        null,
      );
    }
    if (changes['name']) {
      await people.updatePerson(
        system,
        personId,
        {
          givenName: wanted.givenName,
          familyName: wanted.familyName,
          expectedRevision: person.revision,
          reason: 'First-run setup command',
          policyReferences: [],
        },
        null,
      );
    }
    this.step('update', 'Administrator', describeChanges(changes));
  }

  /** §4.8: a token is matched by issuer and subject, so another issuer could never sign in. */
  private issuer(requested: string | undefined): string {
    const expected = this.app.get<AppConfig>(APP_CONFIG).AUTH_ISSUER;
    if (requested && requested !== expected) {
      throw new BootstrapRefused(
        `The API accepts sign-ins from "${expected}" (AUTH_ISSUER), so an administrator from "${requested}" could never sign in.`,
      );
    }
    return expected;
  }

  private async starterRecords(organizationId: string): Promise<void> {
    const system = this.system(organizationId);
    const definitions = this.app.get(EntitlementDefinitionsService);
    const known = await definitions.list(system, {});
    for (const definition of STARTER_DEFINITIONS) {
      // Any definition of the kind will do: staff may have renamed or replaced the first one.
      if (known.some((d) => d.kind === definition.kind)) {
        this.step('keep', 'Entitlement', definition.name);
        continue;
      }
      await definitions.create(
        system,
        { ...definition, equivalenceRule: {}, policyReferences: [] },
        null,
      );
      this.step('create', 'Entitlement', definition.name);
    }
    const policies = this.app.get(PoliciesService);
    const { items } = await policies.list(system, { kind: STARTER_ELIGIBILITY.kind, limit: 1 });
    if (items.length > 0) {
      this.step('keep', 'Policy', 'an eligibility rule exists');
      return;
    }
    await policies.createPolicyVersion(
      system,
      {
        ...STARTER_ELIGIBILITY,
        effectiveFrom: this.app.get<Clock>(CLOCK).now().toISOString(),
        policyReferences: [],
      },
      null,
    );
    this.step(
      'create',
      'Policy',
      `draft eligibility rule "${STARTER_ELIGIBILITY.title}", to approve on the dashboard`,
    );
  }
}

function addressText(address: Record<string, unknown> | null): string | null {
  if (!address) return null;
  const lines = Object.values(address).filter((v): v is string => typeof v === 'string');
  return lines.length > 0 ? lines.join(', ') : null;
}

function describeChanges(changes: Record<string, { from: string | null; to: string }>): string {
  const label: Record<string, string> = {
    name: 'name',
    email: 'email',
    address: 'address',
    timezone: 'time zone',
    defaultCurrency: 'currency',
  };
  return Object.entries(changes)
    .map(([key, change]) => `${label[key] ?? key} "${change.from ?? 'not set'}" to "${change.to}"`)
    .join(', ');
}
