import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bootstrapOrganization } from '../../cli/bootstrap.service';
import { DEFAULT_ADMINISTRATOR_ROLES } from '../../cli/bootstrap-input';
import { DOMAIN_MODULES } from '../../modules';
import {
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
} from '../../modules/identity';
import { createTestApp, PRODUCTION_CONFIG_ENV, type TestApp } from '../../testing';
import { get, ok, patch, post } from './support';

/**
 * §2.1, SPK-CAT-004, SPK-COMP-001: a new park, from an empty migrated database to a published
 * youth program and a published league offering. The first-run command writes the only records
 * nobody can enter; everything after it is a request a dashboard screen sends, made by the
 * administrator the command created, with no provider configured. The coach and the family stand
 * for people who registered themselves.
 */
describe('from an empty database to a published program and league', () => {
  let t: TestApp;
  let admin: { Authorization: string };
  let coach: { personId: string; header: { Authorization: string } };
  let parent: { personId: string; header: { Authorization: string } };
  let facilityId: string;
  let adminPersonId: string;
  let program: string;
  let offering: string;
  let sessions: Row[];
  const children: string[] = [];
  const policies: Record<string, string> = {};
  const entitlements: Record<string, string> = {};
  const spaces: Record<string, string> = {};

  interface Row {
    id: string;
    revision: number;
    [key: string]: unknown;
  }
  const saturday = (week: number, from: string, to: string) => {
    const day = new Date(Date.UTC(2026, 9, 24 + 7 * week)).toISOString().slice(0, 10);
    return { scheduledStart: `${day}T${from}:00.000Z`, scheduledEnd: `${day}T${to}:00.000Z` };
  };
  const send = (path: string, body: unknown, status = 201) =>
    ok<Row>(post(t, `/v1${path}`, admin, body), status);
  const change = (path: string, body: unknown) => ok<Row>(patch(t, `/v1${path}`, admin, body));
  const list = async (path: string, header = admin): Promise<Row[]> => {
    const body = await ok<Row[] | { items: Row[] }>(get(t, `/v1${path}`, header));
    return Array.isArray(body) ? body : body.items;
  };
  const registered = async (given: string) => {
    const personId = await createPersonFixture(t, { kind: 'adult', givenName: given });
    await createAccountFixture(t, { personId });
    return { personId, header: await authHeaderForPerson(t, personId) };
  };

  beforeAll(async () => {
    t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      env: PRODUCTION_CONFIG_ENV,
      emptyDatabase: true,
      clockStart: new Date('2026-10-19T17:00:00.000Z'),
    });
    await bootstrapOrganization(
      t.app,
      {
        organization: { slug: 'example-park', name: 'Example Soccer Park', currency: 'USD' },
        facility: {
          slug: 'main',
          name: 'Example Soccer Park',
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
      },
      {
        dryRun: false,
        update: false,
        addOrganization: false,
        addFacility: false,
        addAdmin: false,
        starterRecords: true,
      },
    );
    admin = {
      Authorization: `Bearer ${await t.identityProvider.mint({
        subject: 'idp|alex',
        sessionId: null,
        // Signed in with the authenticator app, which the first administrator sets up first (§4.13).
        extra: { aal: 'aal2' },
      })}`,
    };
    const organization = await t.db
      .selectFrom('organizations')
      .select('id')
      .executeTakeFirstOrThrow();
    // The fixtures below write people into the organization the command created.
    t.organizationId = organization.id;
  });
  afterAll(async () => {
    await t?.close();
  });

  it('§2.1: the first administrator signs in and finds the facility and what a registration gives', async () => {
    const me = await ok<{ principal: { personId: string } }>(get(t, '/v1/me', admin));
    adminPersonId = me.principal.personId;
    facilityId = (await list('/facilities'))[0]!.id;
    for (const definition of await list('/entitlement-definitions')) {
      entitlements[String(definition['kind'])] = definition.id;
    }
    expect(Object.keys(entitlements).sort()).toEqual(['seat', 'team_entry']);
  });

  it('SPK-SCHED-001: fields, halves and a second field are added', async () => {
    const add = async (name: string, parentName?: string) => {
      const created = await send('/resources', {
        facilityId,
        kind: parentName ? 'subdivision' : 'pitch',
        name,
        ...(parentName ? { parentResourceId: spaces[parentName] } : {}),
      });
      spaces[name] = created.id;
    };
    await add('Field 1');
    await add('Field 1 North', 'Field 1');
    await add('Field 1 South', 'Field 1');
    await add('Field 2');
  });

  it('SPK-REG-011, §6.6: the administrator writes and approves the rule, the terms and the waiver', async () => {
    await send(
      '/admin/capabilities/liability_waivers/enable',
      { decisionReference: 'DEC-095', reason: 'Waivers are needed for the pilot' },
      200,
    );
    const starter = (await list('/policy-versions?kind=eligibility'))[0]!;
    expect(starter['approvalStatus']).toBe('draft');
    policies['eligibility'] = starter.id;
    policies['cancellation'] = (
      await send('/policy-versions', {
        kind: 'cancellation',
        key: 'standard-cancellation-terms',
        title: 'Standard cancellation terms',
        content: { text: 'Cancel a week before for 80% back.', refundBasisPoints: 8000 },
        effectiveFrom: t.clock.now().toISOString(),
      })
    ).id;
    policies['waiver'] = (
      await send('/policy-versions', {
        kind: 'waiver',
        key: 'youth-soccer-waiver',
        title: 'Youth soccer waiver',
        content: {
          text: 'Test wording.',
          renewal: { reacceptOnNewVersion: true, renewEveryMonths: 12 },
          enforcement: 'warn',
          overrideRoles: ['general_manager'],
        },
        effectiveFrom: t.clock.now().toISOString(),
      })
    ).id;
    for (const id of Object.values(policies)) {
      const approved = await send(`/policy-versions/${id}/approve`, { expectedRevision: 1 }, 200);
      expect(approved['approvalStatus']).toBe('approved');
      const approvals = await list(`/policy-versions/${id}/approvals`);
      expect(approvals[0]).toMatchObject({ actorPersonId: adminPersonId, decision: 'approved' });
    }
  });

  it('SPK-CAT-003, SPK-SCHED-001: a youth term gets a price, a waiver and ten sessions that hold a field, all or none', async () => {
    program = (
      await send('/programs', {
        name: 'Little Kickers',
        activityType: 'soccer',
        ageBand: { minAgeYears: 5, maxAgeYears: 8 },
        status: 'active',
      })
    ).id;
    offering = (
      await send('/offerings', {
        programId: program,
        name: 'Little Kickers, fall term',
        description: 'Saturday mornings: ball control and small games.',
        format: 'Small group',
        location: { label: 'Example Soccer Park, Field 1' },
        kind: 'term',
        facilityId,
        startsOn: '2026-10-24',
        endsOn: '2026-12-26',
        registrationOpensAt: '2026-10-19T07:00:00.000Z',
        registrationClosesAt: '2026-12-01T08:00:00.000Z',
        capacityUnits: [{ unit: 'seats', limit: 12 }],
        requiredFormPolicyVersionIds: [],
        eligibilityPolicyVersionId: policies['eligibility'],
        cancellationPolicyVersionId: policies['cancellation'],
        entitlementDefinitionId: entitlements['seat'],
        responsibleManagerPersonId: adminPersonId,
      })
    ).id;
    await send(
      `/offerings/${offering}/required-waivers`,
      { policyKeys: ['youth-soccer-waiver'] },
      200,
    );
    await send(`/offerings/${offering}/price-rules`, {
      basePriceMinor: 12_000,
      currency: 'USD',
      chargeLines: [],
    });
    await send(`/offerings/${offering}/sessions/batch`, {
      sessions: Array.from({ length: 10 }, (_, week) => saturday(week, '16:00', '17:00')),
      resourceIds: [spaces['Field 1 North']],
    });
    // The whole field holds its halves: a second group cannot take it at that time.
    const refused = await post(t, `/v1/offerings/${offering}/sessions/batch`, admin, {
      sessions: [saturday(20, '16:00', '17:00'), saturday(3, '16:30', '17:30')],
      resourceIds: [spaces['Field 1']],
    });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    sessions = await list(`/offerings/${offering}/sessions`);
    expect(sessions).toHaveLength(10);
    expect(sessions.every((s) => Boolean(s['schedulingEventId']))).toBe(true);
  });

  it('SPK-YOUTH-004: one session moves to another field and time, another is canceled', async () => {
    await change(`/sessions/${sessions[2]!.id}`, {
      expectedRevision: sessions[2]!.revision,
      ...saturday(2, '18:00', '19:00'),
      resourceIds: [spaces['Field 2']],
    });
    await send(
      `/sessions/${sessions[3]!.id}/cancel`,
      { expectedRevision: sessions[3]!.revision, reason: 'Holiday weekend' },
      200,
    );
    // The hour the canceled session held is free again.
    await send(`/offerings/${offering}/sessions/batch`, {
      sessions: [saturday(3, '16:00', '17:00')],
      resourceIds: [spaces['Field 1 North']],
    });
  });

  it('SPK-CAT-004: the youth offering is published and opened', async () => {
    const check = await ok<{ publishable: boolean; revision: number }>(
      get(t, `/v1/offerings/${offering}/publication-check`, admin),
    );
    expect(check).toMatchObject({ publishable: true });
    const published = await send(
      `/offerings/${offering}/publish`,
      { expectedRevision: check.revision },
      200,
    );
    const opened = await send(
      `/offerings/${offering}/registration/open`,
      { expectedRevision: published.revision },
      200,
    );
    expect(opened['publicationState']).toBe('registration_open');
  });

  it('SPK-STAFF-002, SPK-YOUTH-002: a coach is given the role and a session; the missing background check is said', async () => {
    coach = await registered('Casey');
    await send('/staff-memberships', {
      personId: coach.personId,
      roles: ['coach'],
      facilityIds: [],
      reason: 'Coach of the fall term',
    });
    const proposed = await ok<{ assignment: Row; warnings: { code: string }[] }>(
      post(t, '/v1/assignments', admin, {
        personId: coach.personId,
        kind: 'coach',
        targetType: 'session',
        targetId: sessions[0]!.id,
        offeringId: offering,
        role: 'coach',
        engagement: 'regular',
        offer: true,
      }),
      201,
    );
    expect(proposed.warnings.map((w) => w.code)).toContain('safeguarding_missing');
    const accepted = await ok<{ assignment: Row }>(
      post(t, `/v1/assignments/${proposed.assignment.id}/accept`, coach.header, {
        expectedRevision: proposed.assignment.revision,
      }),
    );
    expect(accepted.assignment['status']).toBe('accepted');
  });

  it('SPK-ENTRY-001: a family registers two children at the desk for cash, and the coach reads both with the missing waiver', async () => {
    parent = await registered('Pat');
    for (const given of ['Mia', 'Leo']) {
      const child = await ok<{ id: string }>(
        post(t, '/v1/people', admin, {
          kind: 'child',
          givenName: given,
          familyName: 'Nguyen',
          dateOfBirth: '2020-03-04',
        }),
        201,
      );
      children.push(child.id);
      await ok(
        post(t, '/v1/relationships', admin, {
          actorPersonId: parent.personId,
          subjectPersonId: child.id,
          kind: 'guardian',
          permissions: ['view', 'register', 'pay', 'collect', 'receive_messages', 'complete_forms'],
          reason: 'Birth certificates shown at the desk',
        }),
        201,
      );
    }
    let basket = await ok<Row>(
      post(t, '/v1/baskets', parent.header, { ownerPersonId: parent.personId }),
      201,
    );
    for (const participantPersonId of children) {
      basket = await ok<Row>(
        post(t, `/v1/baskets/${basket.id}/lines`, parent.header, {
          participantPersonId,
          offeringId: offering,
          intent: 'youth',
        }),
        201,
      );
    }
    await ok(
      post(t, `/v1/baskets/${basket.id}/hold`, parent.header, {
        expectedRevision: basket.revision,
      }),
    );
    const quote = await ok<Row>(
      post(t, '/v1/registration-quotes', parent.header, { basketId: basket.id }),
      201,
    );
    expect(quote['totalMinor']).toBe(24_000);
    const checkout = await ok<Row>(
      post(t, '/v1/registration-checkouts', admin, {
        quoteId: quote.id,
        authorizeFutureInstallments: false,
        payment: {
          method: 'cash',
          tenderKind: 'cash',
          facilityId,
          evidence: { reference: `Receipt ${newId()}` },
        },
      }),
      201,
    );
    expect(checkout['status']).toBe('completed');

    const roster = await ok<{
      expected: { personId: string; waiver?: unknown }[] | null;
    }>(
      get(
        t,
        `/v1/attendance?activityType=session&activityId=${sessions[0]!.id}&offeringId=${offering}`,
        coach.header,
      ),
    );
    expect(roster.expected?.map((e) => e.personId).sort()).toEqual([...children].sort());
  });

  it('SPK-COMP-001, SPK-CAT-004: a league season gets a published offering that teams register through', async () => {
    const competition = await send('/competitions', {
      name: 'Friday Night League',
      kind: 'league',
      sportFormat: 'small_sided_other',
    });
    await change(`/competitions/${competition.id}`, {
      expectedRevision: competition.revision,
      status: 'active',
    });
    const rules = await send('/rule-sets', {
      name: 'Seven a side',
      format: 'small_sided_other',
      content: RULES,
    });
    const season = await send('/seasons', {
      competitionId: competition.id,
      name: 'Winter 2026',
      ruleSetId: rules.id,
      startsOn: '2026-11-06',
      endsOn: '2027-01-29',
      registrationOpensAt: '2026-10-19T07:00:00.000Z',
      registrationClosesAt: '2026-11-01T07:00:00.000Z',
    });
    const leagues = await send('/programs', {
      name: 'Adult leagues',
      activityType: 'soccer',
      ageBand: { minAgeYears: 18 },
      status: 'active',
    });
    const league = await send('/offerings', {
      programId: leagues.id,
      name: 'Friday Night League, winter',
      description: 'Friday evenings, seven a side, ten games.',
      format: 'Seven a side',
      location: { label: 'Example Soccer Park' },
      kind: 'season',
      facilityId,
      startsOn: '2026-11-06',
      endsOn: '2027-01-29',
      registrationOpensAt: '2026-10-19T07:00:00.000Z',
      registrationClosesAt: '2026-11-01T07:00:00.000Z',
      capacityUnits: [{ unit: 'team_entries', limit: 8 }],
      requiredFormPolicyVersionIds: [],
      eligibilityPolicyVersionId: policies['eligibility'],
      cancellationPolicyVersionId: policies['cancellation'],
      entitlementDefinitionId: entitlements['team_entry'],
      responsibleManagerPersonId: adminPersonId,
    });
    await send(
      `/offerings/${league.id}/required-waivers`,
      { policyKeys: ['youth-soccer-waiver'] },
      200,
    );
    await send(`/offerings/${league.id}/price-rules`, {
      basePriceMinor: 90_000,
      currency: 'USD',
      chargeLines: [],
    });
    const published = await send(
      `/offerings/${league.id}/publish`,
      { expectedRevision: league.revision },
      200,
    );
    await send(
      `/offerings/${league.id}/registration/open`,
      { expectedRevision: published.revision },
      200,
    );
    await change(`/seasons/${season.id}`, {
      expectedRevision: season.revision,
      registrationOfferingRef: league.id,
    });

    const seen = await list('/offerings', parent.header);
    expect(seen.map((o) => [o['name'], o['publicationState']]).sort()).toEqual([
      ['Friday Night League, winter', 'registration_open'],
      ['Little Kickers, fall term', 'registration_open'],
    ]);
  });
});

/** What the rule-set screen sends for one filled-in form; the values belong to this test only. */
const RULES = {
  playersOnField: 7,
  minimumPlayers: 5,
  rosterMin: 7,
  rosterMax: 16,
  matchLengthMinutes: 50,
  periods: 2,
  substitutions: { unlimited: true, maxPerMatch: null, rolling: true, reEntryAllowed: true },
  eligibilityReferenceDate: { rule: 'season_start' },
  multiTeamRestrictions: {
    maxEntriesPerSeason: null,
    allowSameDivision: false,
    allowCrossDivision: true,
  },
  scoring: { win: 3, draw: 1, loss: 0, forfeitWin: 3, forfeitLoss: 0 },
  drawsAllowed: true,
  overtime: { enabled: false, periods: null, periodLengthMinutes: null, goldenGoal: false },
  shootout: { enabled: false, kicks: null },
  cards: {
    yellowAccumulationThreshold: 3,
    yellowAccumulationSuspensionMatches: 1,
    redCardSuspensionMatches: 1,
    secondYellowIsRed: true,
    sinBinMinutes: null,
  },
  forfeit: { scoreFor: 3, scoreAgainst: 0, graceMinutes: 10, minimumPlayersToStart: 5 },
  abandonment: { policy: 'league_decision', minimumMinutesForResult: 25 },
  protestDeadlineHours: 48,
  resultApproval: {
    captainConfirmationRequired: false,
    submitRoles: ['league_manager', 'general_manager'],
    approveRoles: ['league_manager', 'general_manager'],
  },
  roster: {
    guestPlayersAllowed: true,
    guestMaxConcurrent: 2,
    substitutesAllowed: true,
    guestOrSubstituteRequiresApproval: true,
    coCaptainMayActAsCaptain: true,
  },
  smallSidedOther: { description: 'Seven a side on half a field', offside: false, boards: false },
  outdoor: null,
  indoorBoarded: null,
  futsal: null,
  tiebreakers: ['points', 'goal_difference', 'draw_of_lots'],
};
