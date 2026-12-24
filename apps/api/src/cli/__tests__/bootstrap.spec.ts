import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { actionRegistry } from '../../kernel';
import { DOMAIN_MODULES } from '../../modules';
import { createTestApp, PRODUCTION_CONFIG_ENV, type TestApp } from '../../testing';
import {
  BootstrapUsageError,
  DEFAULT_ADMINISTRATOR_ROLES,
  parseBootstrapArguments,
  type BootstrapCommand,
  type BootstrapInput,
  type BootstrapOptions,
} from '../bootstrap-input';
import { bootstrapOrganization, BootstrapRefused } from '../bootstrap.service';

const INPUT: BootstrapInput = {
  organization: { slug: 'example-park', name: 'Example Soccer Park', currency: 'USD' },
  facility: {
    slug: 'main',
    name: 'Example Soccer Park, indoor fields',
    timezone: 'America/Los_Angeles',
    addressLines: ['100 Example Way', 'Las Vegas, NV 89101'],
  },
  administrator: {
    givenName: 'Alex',
    familyName: 'Rivera',
    email: 'alex@example.test',
    subject: 'idp|alex',
    roles: [...DEFAULT_ADMINISTRATOR_ROLES],
  },
};
const OPTIONS: BootstrapOptions = {
  dryRun: false,
  update: false,
  addOrganization: false,
  addFacility: false,
  addAdmin: false,
  starterRecords: true,
};
const TABLES = [
  'organizations',
  'facilities',
  'persons',
  'contact_points',
  'accounts',
  'staff_memberships',
  'entitlement_definitions',
  'policy_versions',
  'audit_records',
  'outbox_events',
] as const;

/**
 * §4.1, §2.1, §4.14: the first command of a production deployment, on an empty migrated database
 * with NODE_ENV=production and managed identity.
 */
describe('first-run setup of an empty production database', () => {
  let t: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      env: PRODUCTION_CONFIG_ENV,
      emptyDatabase: true,
    });
  });
  afterAll(async () => {
    await t?.close();
  });

  const counts = async (): Promise<Record<string, number>> => {
    const out: Record<string, number> = {};
    for (const table of TABLES) {
      const row = await t.db
        .selectFrom(table)
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .executeTakeFirstOrThrow();
      out[table] = Number(row.n);
    }
    return out;
  };
  const signIn = async (subject: string) => ({
    Authorization: `Bearer ${await t.identityProvider.mint({ subject, sessionId: null })}`,
  });

  it('§4.14: a dry run reports the plan and writes nothing', async () => {
    expect(t.config.NODE_ENV).toBe('production');
    const before = await counts();
    expect(before['organizations']).toBe(0);
    const result = await bootstrapOrganization(t.app, INPUT, { ...OPTIONS, dryRun: true });
    expect(result.dryRun).toBe(true);
    expect(result.steps.map((s) => [s.action, s.item])).toEqual([
      ['create', 'Organization'],
      ['create', 'Facility'],
      ['create', 'Administrator'],
      ['create', 'Entitlement'],
      ['create', 'Entitlement'],
      ['create', 'Policy'],
    ]);
    expect(await counts()).toEqual(before);
  });

  it('§2.1: refuses to leave an organization nobody can administer', async () => {
    const { administrator: _none, ...withoutAdministrator } = INPUT;
    await expect(bootstrapOrganization(t.app, withoutAdministrator, OPTIONS)).rejects.toThrow(
      /Nobody can administer this organization yet/,
    );
    expect((await counts())['organizations']).toBe(0);
  });

  it('§4.8: refuses an administrator whose tokens the API would never accept', async () => {
    await expect(
      bootstrapOrganization(
        t.app,
        { ...INPUT, administrator: { ...INPUT.administrator!, issuer: 'https://other.example' } },
        OPTIONS,
      ),
    ).rejects.toThrow(/could never sign in/);
    expect((await counts())['organizations']).toBe(0);
  });

  it('§2.1, §4.14: creates the organization, facility and administrator, each with an audit record', async () => {
    const result = await bootstrapOrganization(t.app, INPUT, OPTIONS);
    const organization = await t.db
      .selectFrom('organizations')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(organization).toMatchObject({
      id: result.organization.id,
      slug: 'example-park',
      name: 'Example Soccer Park',
      default_currency: 'USD',
      status: 'active',
    });
    const facility = await t.db.selectFrom('facilities').selectAll().executeTakeFirstOrThrow();
    expect(facility).toMatchObject({
      id: result.facility.id,
      timezone: 'America/Los_Angeles',
      address: { line1: '100 Example Way', line2: 'Las Vegas, NV 89101' },
    });
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['action', 'target_type', 'target_id', 'actor'])
      .where('organization_id', '=', organization.id)
      .execute();
    expect(audit.map((a) => a.target_type).sort()).toEqual([
      'account',
      'entitlement_definition',
      'entitlement_definition',
      'facility',
      'organization',
      'person',
      'policy_version',
      'staff_membership',
    ]);
    for (const record of audit) {
      expect(record.actor).toMatchObject({ kind: 'system', actorLabel: 'kernel.bootstrap' });
    }
    // Starter policies are drafts: approving is a person's decision (§4.4).
    const policies = await t.db.selectFrom('policy_versions').select('approval_status').execute();
    expect(policies).toEqual([{ approval_status: 'draft' }]);
  });

  it('§4.8, §2.1: the administrator signs in and holds every role asked for, organization-wide', async () => {
    const auth = await signIn('idp|alex');
    const me = await t.http.get('/v1/me').set(auth);
    expect(me.status).toBe(200);
    const permissions = await t.http.get('/v1/me/permissions').set(auth);
    expect(permissions.status).toBe(200);
    const membership = await t.db
      .selectFrom('staff_memberships')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect([...membership.roles].sort()).toEqual([...DEFAULT_ADMINISTRATOR_ROLES].sort());
    expect(membership.facility_ids).toEqual([]);
    const contact = await t.db.selectFrom('contact_points').selectAll().executeTakeFirstOrThrow();
    expect(contact).toMatchObject({ kind: 'email', value: 'alex@example.test', is_primary: true });
    expect(contact.verified_at).not.toBeNull();
  });

  it('§4.7: a second run with the same values changes nothing', async () => {
    const before = await counts();
    const result = await bootstrapOrganization(t.app, INPUT, OPTIONS);
    expect(new Set(result.steps.map((s) => s.action))).toEqual(new Set(['keep']));
    expect(await counts()).toEqual(before);
  });

  it('§2.1: names a difference, and changes it only with --update, audited', async () => {
    const changed: BootstrapInput = {
      ...INPUT,
      organization: { ...INPUT.organization, name: 'Example Park' },
      facility: { ...INPUT.facility, addressLines: ['200 Example Way', 'Las Vegas, NV 89101'] },
    };
    const before = await counts();
    const reported = await bootstrapOrganization(t.app, changed, OPTIONS);
    expect(reported.steps.slice(0, 2).map((s) => s.action)).toEqual(['differs', 'differs']);
    expect(await counts()).toEqual(before);

    const updated = await bootstrapOrganization(t.app, changed, { ...OPTIONS, update: true });
    expect(updated.steps.slice(0, 2).map((s) => s.action)).toEqual(['update', 'update']);
    const facility = await t.db.selectFrom('facilities').selectAll().executeTakeFirstOrThrow();
    expect(facility.address).toEqual({ line1: '200 Example Way', line2: 'Las Vegas, NV 89101' });
    expect(facility.revision).toBe(2);
    const audit = await t.db
      .selectFrom('audit_records')
      .select(['action', 'before_revision', 'after_revision'])
      .where('action', 'in', ['core.organization_updated', 'core.facility_updated'])
      .orderBy('action')
      .execute();
    expect(audit).toEqual([
      { action: 'core.facility_updated', before_revision: 1, after_revision: 2 },
      { action: 'core.organization_updated', before_revision: 1, after_revision: 2 },
    ]);
  });

  it('§2.1: names a corrected administrator email or name as a difference, never as kept, and changes it only with --update', async () => {
    const corrected: BootstrapInput = {
      ...INPUT,
      organization: { ...INPUT.organization, name: 'Example Park' },
      facility: { ...INPUT.facility, addressLines: [] },
      administrator: {
        ...INPUT.administrator!,
        givenName: 'Alexander',
        email: 'Alexander@example.test',
      },
    };
    const administratorStep = async (options: BootstrapOptions, input = corrected) =>
      (await bootstrapOrganization(t.app, input, options)).steps.find(
        (s) => s.item === 'Administrator',
      )!;
    const before = await counts();
    const reported = await administratorStep(OPTIONS);
    expect(reported.action).toBe('differs');
    expect(reported.detail).toContain('email "alex@example.test" to "Alexander@example.test"');
    expect(reported.detail).toContain('"Alex Rivera" to "Alexander Rivera"');
    expect(await counts()).toEqual(before);

    expect((await administratorStep({ ...OPTIONS, update: true })).action).toBe('update');
    const primary = await t.db
      .selectFrom('contact_points')
      .innerJoin('persons', 'persons.id', 'contact_points.person_id')
      .select(['persons.given_name', 'contact_points.value', 'contact_points.verified_at'])
      .where('contact_points.is_primary', '=', true)
      .executeTakeFirstOrThrow();
    expect(primary).toMatchObject({ given_name: 'Alexander', value: 'alexander@example.test' });
    expect(primary.verified_at).not.toBeNull();

    // Kept: what is stored is printed, with the roles held now, whatever roles the command names.
    const kept = await administratorStep(OPTIONS, {
      ...corrected,
      administrator: { ...corrected.administrator!, roles: ['system_administrator'] },
    });
    expect(kept.action).toBe('keep');
    expect(kept.detail).toContain('Alexander Rivera <alexander@example.test>');
    expect(kept.detail).toContain('program_manager');
    // Back to the values the later tests use.
    await administratorStep(
      { ...OPTIONS, update: true },
      { ...corrected, administrator: INPUT.administrator! },
    );
  });

  it('SPK-SCHED-008: the time zone changes before anything is scheduled and never after', async () => {
    const denver: BootstrapInput = {
      ...INPUT,
      organization: { ...INPUT.organization, name: 'Example Park' },
      facility: { ...INPUT.facility, timezone: 'America/Denver' },
    };
    const update = { ...OPTIONS, update: true };
    await bootstrapOrganization(t.app, denver, update);
    const { id, organization_id, timezone } = await t.db
      .selectFrom('facilities')
      .selectAll()
      .executeTakeFirstOrThrow();
    expect(timezone).toBe('America/Denver');
    await t.db
      .insertInto('events')
      .values({
        id: newId(),
        organization_id,
        facility_id: id,
        kind: 'session',
        title: 'First class',
        timezone,
        scheduled_start: new Date('2027-01-12T17:00:00Z'),
        scheduled_end: new Date('2027-01-12T18:00:00Z'),
        status: 'draft',
        source_type: 'offering',
        source_id: newId(),
      } as never)
      .execute();
    await expect(
      bootstrapOrganization(
        t.app,
        { ...denver, facility: { ...denver.facility, timezone: 'America/Los_Angeles' } },
        update,
      ),
    ).rejects.toThrow(/activities are already scheduled/);
  });

  describe('beside what exists', () => {
    const second: BootstrapInput = {
      ...INPUT,
      organization: { ...INPUT.organization, name: 'Example Park' },
      facility: { ...INPUT.facility, timezone: 'America/Denver', addressLines: [] },
      administrator: {
        givenName: 'Sam',
        familyName: 'Lee',
        email: 'sam@example.test',
        subject: 'idp|sam',
        roles: ['system_administrator'],
      },
    };
    let before: Record<string, number>;
    beforeEach(async () => {
      before = await counts();
    });

    it('§4.14: refuses a second administrator, facility or organization unless asked for it', async () => {
      await expect(bootstrapOrganization(t.app, second, OPTIONS)).rejects.toThrow(
        /already has an administrator/,
      );
      await expect(
        bootstrapOrganization(
          t.app,
          { ...INPUT, facility: { ...INPUT.facility, slug: 'annex' } },
          OPTIONS,
        ),
      ).rejects.toThrow(/already has the facility "main"/);
      await expect(
        bootstrapOrganization(
          t.app,
          { ...INPUT, organization: { slug: 'typo-park', name: 'Typo' } },
          OPTIONS,
        ),
      ).rejects.toBeInstanceOf(BootstrapRefused);
      expect(await counts()).toEqual(before);
    });

    it('SPK-AT-025: a wrong sign-in id is corrected with --update instead of locking everyone out', async () => {
      const corrected: BootstrapInput = {
        ...second,
        administrator: { ...INPUT.administrator!, subject: 'idp|alex-real' },
      };
      await expect(bootstrapOrganization(t.app, corrected, OPTIONS)).rejects.toThrow(
        /Pass --update to change it/,
      );
      await bootstrapOrganization(t.app, corrected, { ...OPTIONS, update: true });
      expect((await t.http.get('/v1/me').set(await signIn('idp|alex-real'))).status).toBe(200);
      expect((await t.http.get('/v1/me').set(await signIn('idp|alex'))).status).toBe(401);
      expect((await counts())['persons']).toBe(before['persons']);
    });

    it('§2.1: --add-admin adds one, and a person who already registered keeps their record', async () => {
      const organizationId = (
        await t.db.selectFrom('organizations').select('id').executeTakeFirstOrThrow()
      ).id;
      const personId = newId();
      await t.db
        .insertInto('persons')
        .values({
          id: personId,
          organization_id: organizationId,
          kind: 'adult',
          given_name: 'Sam',
          family_name: 'Lee',
          date_of_birth: null,
          source: 'self_service',
          created_by: JSON.stringify({ kind: 'system' }),
          created_by_person_id: null,
          merged_into_person_id: null,
          colour: null,
        } as never)
        .execute();
      await t.db
        .insertInto('accounts')
        .values({
          id: newId(),
          organization_id: organizationId,
          issuer: t.config.AUTH_ISSUER,
          subject: 'idp|sam',
          person_id: personId,
          last_login_at: null,
          disabled_at: null,
          disabled_reason: null,
        })
        .execute();
      const result = await bootstrapOrganization(
        t.app,
        { ...second, administrator: { ...second.administrator!, givenName: 'Alex' } },
        { ...OPTIONS, addAdmin: true },
      );
      expect(result.administrator?.personId).toBe(personId);
      // A sign-in id typed by mistake would make somebody else the administrator, so the command
      // names the person it belongs to, not the name on the command line.
      expect(result.steps.find((s) => s.item === 'Administrator')?.detail).toMatch(
        /^Sam Lee <sam@example\.test>, who already has this sign-in, /,
      );
      const me = await t.http.get('/v1/me/permissions').set(await signIn('idp|sam'));
      expect(me.status).toBe(200);
      // Run again: both administrators are in place, nothing more is written.
      const after = await counts();
      await bootstrapOrganization(t.app, second, OPTIONS);
      expect(await counts()).toEqual(after);
    });
  });
});

describe('the first administrator can do the rest from the dashboard (§2.1)', () => {
  let t: TestApp;
  let auth: { Authorization: string };
  let administratorPersonId: string;
  let key = 0;

  beforeAll(async () => {
    t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      env: PRODUCTION_CONFIG_ENV,
      emptyDatabase: true,
    });
    const result = await bootstrapOrganization(t.app, INPUT, OPTIONS);
    administratorPersonId = result.administrator!.personId;
    auth = {
      Authorization: `Bearer ${await t.identityProvider.mint({
        subject: 'idp|alex',
        sessionId: null,
        extra: { aal: 'aal2' },
      })}`,
    };
  });
  afterAll(async () => {
    await t?.close();
  });
  const post = (path: string, body: object) =>
    t.http
      .post(`/v1${path}`)
      .set(auth)
      .set('Idempotency-Key', `bootstrap-${(key += 1)}`)
      .send(body);

  it('§4.4, §6.6: drafts and approves an eligibility, a waiver and a cancellation policy, recorded as the approver', async () => {
    const enabled = await post('/admin/capabilities/liability_waivers/enable', {
      decisionReference: 'DEC-095',
      reason: 'Pilot',
    });
    expect(enabled.status, JSON.stringify(enabled.body)).toBe(200);
    const contents = {
      eligibility: { text: 'Anyone in the age range.' },
      waiver: {
        text: 'I accept the risk.',
        renewal: { reacceptOnNewVersion: true, renewEveryMonths: 12 },
        enforcement: 'warn',
        overrideRoles: [],
      },
      cancellation: { text: 'Full refund until the first session.', refundBasisPoints: 10_000 },
    };
    for (const [kind, content] of Object.entries(contents)) {
      const draft = await post('/policy-versions', {
        kind,
        key: `pilot-${kind}`,
        title: `Pilot ${kind}`,
        content,
        effectiveFrom: t.clock.now().toISOString(),
      });
      expect(draft.status, JSON.stringify(draft.body)).toBe(201);
      const approved = await post(`/policy-versions/${draft.body.id}/approve`, {
        expectedRevision: draft.body.revision,
      });
      expect(approved.status, `${kind}: ${JSON.stringify(approved.body)}`).toBe(200);
      const approvals = await t.http
        .get(`/v1/policy-versions/${draft.body.id}/approvals`)
        .set(auth);
      expect(approvals.body).toHaveLength(1);
      expect(approvals.body[0].actorPersonId).toBe(administratorPersonId);
    }
  });

  it('§2.1: the default roles reach every staff action but those of an assigned coach or official and of maintenance staff', () => {
    const reach = new Set<string>(DEFAULT_ADMINISTRATOR_ROLES);
    const out = actionRegistry
      .list()
      .filter((a) => a.staffRoles.length > 0 && !a.staffRoles.some((r) => reach.has(r)))
      .map((a) => a.id);
    // Each belongs to a role the administrator gives out under Accounts and roles.
    expect(out).toEqual([
      'competition.follow_up_own_injury_report',
      'entry.check_in_assigned',
      'entry.correct_assigned_attendance',
      'entry.read_assigned_attendance',
      'entry.read_assigned_checkin',
      'entry.read_assigned_participant_contacts',
      'entry.record_assigned_attendance',
      'entry.record_assigned_release',
      'facilities.record_inspection',
      'facilities.schedule_preventive_maintenance',
    ]);
  });
});

describe('the command line of the first-run setup', () => {
  const flags = [
    '--org-slug=example-park',
    '--org-name=Example Soccer Park',
    '--currency=USD',
    '--facility-slug=main',
    '--facility-name=Main',
    '--timezone=America/Los_Angeles',
    '--address-line=100 Example Way',
    '--address-line=Las Vegas, NV 89101',
    '--admin-given-name=Alex',
    '--admin-family-name=Rivera',
    '--admin-email=alex@example.test',
    '--admin-subject=idp|alex',
  ];

  it('reads flags, and the same values from a file', () => {
    const fromFlags = parseBootstrapArguments([...flags, '--dry-run']) as BootstrapCommand;
    expect(fromFlags.options.dryRun).toBe(true);
    expect(fromFlags.input.facility.addressLines).toEqual([
      '100 Example Way',
      'Las Vegas, NV 89101',
    ]);
    expect(fromFlags.input.administrator?.roles).toEqual(DEFAULT_ADMINISTRATOR_ROLES);
    const fromFile = parseBootstrapArguments(['--file', 'setup.json'], () =>
      JSON.stringify(fromFlags.input),
    ) as BootstrapCommand;
    expect(fromFile.input).toEqual(fromFlags.input);
  });

  it('SPK-SCHED-008: refuses an unknown time zone and names every missing flag', () => {
    expect(() =>
      parseBootstrapArguments(
        flags.map((f) => (f.startsWith('--timezone') ? '--timezone=PST8' : f)),
      ),
    ).toThrow(/--timezone: is not an IANA time zone/);
    expect(() => parseBootstrapArguments(['--org-slug=example-park'])).toThrow(
      /--org-name: is required[\s\S]*--facility-slug: is required/,
    );
    expect(() => parseBootstrapArguments(['--organisation=x'])).toThrow(BootstrapUsageError);
    expect(() => parseBootstrapArguments([...flags, '--admin-roles=program_manager'])).toThrow(
      /must include system_administrator/,
    );
  });
});
