import type { INestApplicationContext } from '@nestjs/common';
import { CAPABILITIES, CAPABILITY_IDS, type Principal } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CapabilityService } from '../../kernel/capabilities/capability.service';
import { DOMAIN_MODULES } from '../../modules';
import {
  OfferingExtrasService,
  OfferingsService,
  PoliciesService,
  PriceRulesService,
  SessionsService,
  WaiversService,
} from '../../modules/catalog';
import { MessageScheduleService } from '../../modules/communications';
import { SeasonsService, StandingsService } from '../../modules/competition';
import { TeamWaitlistService } from '../../modules/competition/services/team-waitlist.service';
import { BookingRostersService } from '../../modules/enrollment/services/booking-rosters.service';
import { MoneyDocumentsService, PosOpenAmountService } from '../../modules/finance';
import { pdfShownText } from '../../modules/finance/testing/pdf-text';
import { PrincipalResolver } from '../../modules/identity';
import { ExpectedAbsencesService } from '../../modules/entry';
import { WaitlistService } from '../../modules/enrollment';
import { localDateOf, SlotHoldsService } from '../../modules/scheduling';
import { ContactLogService } from '../../modules/support';
import { createTestApp, type TestApp } from '../../testing/test-app';
import { WAIVER_KEY } from '../demo/catalog';
import { COACH_MESSAGES_DEMO } from '../demo/coach-messages';
import { DESK_RULES_DEMO } from '../demo/desk-rules';
import { DEMO_TIMEZONE, seedDemo, type DemoSeedSummary } from '../seed-demo';

/**
 * The demo dataset (ADR-007; design section 4 "Demo mode"): `seedDemo` on a fully migrated
 * database with every domain module, read back through the modules' own read services and, for
 * what a visitor or the seeded parent sees, through the HTTP routes. The clock stands at a
 * Wednesday morning at the facility; the last test runs the seed late on a Sunday evening, when
 * today's class and tonight's rental are already over.
 */
type Json = Record<string, unknown>;

/** The record id in a staff dashboard path of the summary (`/leagues/seasons/<id>/results`). */
function idIn(path: string | undefined): string {
  const id = (path ?? '').split('/').find((part) => /^[0-9a-f-]{36}$/.test(part));
  if (!id) throw new Error(`no record id in ${path}`);
  return id;
}

/**
 * Row counts of every table of the test database's schema. `current_schema()`, not `public`: on
 * PostgreSQL (`TEST_DATABASE_URL`) each test file migrates into a schema of its own.
 */
async function tableCounts(t: TestApp): Promise<Record<string, number>> {
  const tables = await sql<{ tablename: string }>`
    select tablename from pg_tables where schemaname = current_schema() order by tablename
  `.execute(t.db);
  const counts: Record<string, number> = {};
  for (const { tablename } of tables.rows) {
    const rows = await sql<{
      n: string;
    }>`select count(*) as n from ${sql.table(tablename)}`.execute(t.db);
    counts[tablename] = Number(rows.rows[0]?.n ?? 0);
  }
  return counts;
}

describe('demo dataset (ADR-007)', () => {
  let t: TestApp;
  let first: DemoSeedSummary;
  let manager: Principal;
  let league: Principal;
  let desk: Principal;

  const principal = async (subject: string): Promise<Principal> => {
    const now = t.clock.now();
    const resolved = await t.app.get(PrincipalResolver).resolve({
      issuer: t.config.AUTH_ISSUER,
      subject,
      sessionId: null,
      issuedAt: now,
      expiresAt: now,
      claims: {},
    });
    if (!resolved) throw new Error(`no account ${subject}`);
    return resolved;
  };
  /**
   * Signs in the way the role picker does and reads a route as that account. One sign-in per
   * account for the file: the token route is rate limited (`dev_tokens`), as a person's is.
   */
  const tokens = new Map<string, string>();
  const as = async (subject: string) => {
    if (!tokens.has(subject)) {
      const account =
        first.accounts.find((a) => a.subject === subject) ??
        first.demo.accounts.find((a) => a.subject === subject);
      const minted = await t.http.post('/v1/dev/tokens').send({ accountId: account?.accountId });
      expect(minted.status).toBe(201);
      tokens.set(subject, minted.body.token as string);
    }
    const header = { Authorization: `Bearer ${tokens.get(subject) as string}` };
    return async <T = Json>(path: string): Promise<T> => {
      const res = await t.http.get(path).set(header);
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
      return res.body as T;
    };
  };

  beforeAll(async () => {
    t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      capabilities: [],
      clockStart: '2026-11-18T18:20:00Z',
    });
    first = await seedDemo(t.app);
    manager = await principal('demo-manager');
    league = await principal('dev-league');
    desk = await principal('dev-desk');
  }, 300_000);
  afterAll(async () => {
    await t?.close();
  });

  it('runs on a fresh database and keeps the summary the launcher reads', () => {
    expect(first.organization.slug).toBe('dev');
    expect(first.facility).toMatchObject({ slug: 'dev-facility', timezone: DEMO_TIMEZONE });
    // The same six sign-in accounts as the development seed, in the same order.
    expect(first.accounts.map((a) => [a.subject, a.roles])).toEqual([
      ['dev-admin', ['system_administrator']],
      ['dev-desk', ['front_desk']],
      ['dev-league', ['league_manager']],
      ['dev-coach', ['coach']],
      ['dev-official', ['official']],
      ['dev-parent', []],
    ]);
    expect(first.devTokens.path).toBe('/v1/dev/tokens');
    // The dataset adds two sign-in accounts: the general manager, who approves and sees money,
    // and the field crew (demo/staff-crew.ts, Phase 8), whose home is Fields.
    expect(first.demo.accounts.map((a) => [a.subject, a.roles])).toEqual([
      [
        'demo-manager',
        [
          'facilities_operator',
          'finance_operator',
          'general_manager',
          'program_manager',
          'scheduler',
        ],
      ],
      ['demo-crew', ['facilities_operator']],
    ]);
    // Nothing the services refused: every part of the dataset was created.
    expect(first.demo.notCreated).toEqual([]);
    // The names apps/staff/src/demo/links.ts knows (its test holds the shape of each).
    expect(Object.keys(first.demo.publicLinks).sort()).toEqual([
      'lobby',
      'publicFixtures',
      'publicSchedule',
      'publicStandings',
    ]);
    expect(Object.keys(first.demo.tourLinks).sort()).toEqual([
      'camp',
      'campUniforms',
      'competition',
      'memberClass',
      'messageSchedule',
      'missingWaiverPerson',
      'openAmountSale',
      'paperWaiverPerson',
      'perSessionClass',
      'registerSession',
      'rentalRoster',
      'season',
      'seasonResults',
      'standings',
      'teamEntries',
      'waitlist',
    ]);
    // The summary is the JSON the launcher parses: it starts with the organization.
    expect(JSON.stringify(first).startsWith('{"organization"')).toBe(true);
  });

  it('walkthrough wording: the names families and staff read are plain made-up names, never "(synthetic)" or "Dev household"', async () => {
    const organization = await t.db
      .selectFrom('organizations')
      .select('name')
      .where('slug', '=', 'dev')
      .executeTakeFirstOrThrow();
    const facility = await t.db
      .selectFrom('facilities')
      .select('name')
      .where('slug', '=', 'dev-facility')
      .executeTakeFirstOrThrow();
    expect(organization.name).toBe('Sportspark');
    expect(facility.name).toBe('Sportspark Las Vegas');
    const households = await t.db.selectFrom('households').select('name').execute();
    expect(households.map((h) => h.name)).toContain('Ortiz household');
    expect(households.map((h) => h.name)).not.toContain('Dev household');
    // The staff accounts people sign in as carry plain names too, never "Dev Desk" and the like.
    const people = await t.db.selectFrom('persons').select(['given_name', 'family_name']).execute();
    const roleNamed = ['Admin', 'Desk', 'League', 'Coach', 'Official', 'Parent'];
    expect(
      people.filter((p) => p.given_name === 'Dev' && roleNamed.includes(p.family_name)),
    ).toEqual([]);
    expect(people).toContainEqual({ given_name: 'Rowan', family_name: 'Sample-Ellis' });
  });

  it('runs a second time without creating anything twice', async () => {
    const before = await tableCounts(t);
    const second = await seedDemo(t.app);
    const after = await tableCounts(t);
    expect(Object.keys(before).length).toBeGreaterThan(150);
    const changed = Object.keys(after).filter((table) => after[table] !== before[table]);
    expect(changed.map((table) => `${table}: ${before[table]} -> ${after[table]}`)).toEqual([]);
    // The second run found every record again: the same ids, links and public codes.
    expect(second).toEqual(first);
    // What the count stands on: the main tables are populated, not empty.
    for (const table of [
      'persons',
      'offerings',
      'offering_sessions',
      'enrollments',
      'team_entries',
      'fixtures',
      'result_revisions',
      'bookings',
      'pos_sales',
      'scheduled_messages',
      'notifications',
    ]) {
      expect(before[table], table).toBeGreaterThan(0);
    }
  }, 120_000);

  it('refuses outside development and without local identity, before touching anything', async () => {
    const appWith = (config: Json) =>
      ({
        get: () => config,
      }) as unknown as INestApplicationContext;
    await expect(seedDemo(appWith({ NODE_ENV: 'production', AUTH_MODE: 'local' }))).rejects.toThrow(
      /NODE_ENV=production/,
    );
    await expect(seedDemo(appWith({ NODE_ENV: 'development', AUTH_MODE: 'oidc' }))).rejects.toThrow(
      /AUTH_MODE=local/,
    );
  });

  it('leaves every capability enabled, each on one of its own applicability decisions', async () => {
    const switches = await t.app.get(CapabilityService).list(first.organization.id);
    expect(switches.map((s) => s.capability).sort()).toEqual([...CAPABILITY_IDS].sort());
    for (const view of switches) {
      expect(view.enabled, view.capability).toBe(true);
      expect(CAPABILITIES[view.capability].applicabilityReferences, view.capability).toContain(
        view.decisionReference,
      );
    }
    expect(first.enabledCapabilities).toEqual([...CAPABILITY_IDS]);
  });

  it('SPK-CAT-004, SPK-PAY-013/014/015, SPK-REG-012: published classes with sessions today, a per-session price, a member price, and a camp with tiers, add-ons and a uniform', async () => {
    const offerings = t.app.get(OfferingsService);
    const sessions = t.app.get(SessionsService);
    const priceRules = t.app.get(PriceRulesService);
    const today = localDateOf(DEMO_TIMEZONE, t.clock.now());

    // A published class, registration open, with a session on today's local date.
    const listed = await offerings.listPublic(manager, {
      organization: 'dev',
      limit: 50,
      view: 'public',
    });
    const term = listed.items.find((o) => o.name.startsWith('Mini kickers'));
    expect(term).toMatchObject({ publicationState: 'registration_open' });
    const termSessions = await sessions.list(manager, term?.id as string);
    expect(termSessions).toHaveLength(8);
    expect(
      termSessions.filter((s) => localDateOf(DEMO_TIMEZONE, new Date(s.scheduledStart)) === today),
    ).toHaveLength(1);
    expect(termSessions.every((s) => s.schedulingEventId !== null)).toBe(true);

    // A per-session rule, three sessions into the term: five classes are left to pay for.
    const perSessionId = idIn(first.demo.tourLinks['perSessionClass']);
    const perSessionRules = await priceRules.list(manager, perSessionId);
    expect(perSessionRules).toEqual([
      expect.objectContaining({ pricingBasis: 'per_session', basePriceMinor: 2_400 }),
    ]);
    const perSession = await offerings.get(manager, perSessionId);
    expect(perSession.price).toMatchObject({
      pricingBasis: 'per_session',
      remainingSessionCount: 5,
      remainingSessionsPriceMinor: 12_000,
    });

    // A member price that needs the membership.
    const memberRules = await priceRules.list(manager, idIn(first.demo.tourLinks['memberClass']));
    expect(memberRules[0]).toMatchObject({
      basePriceMinor: 16_000,
      memberPriceMinor: 12_000,
      memberEntitlementName: 'Park membership benefit',
    });

    // The camp: two tiers, three add-ons (one with limited places) and a jersey in three sizes.
    const options = await t.app
      .get(OfferingExtrasService)
      .purchaseOptions(manager, idIn(first.demo.tourLinks['camp']));
    expect(options.tiers.map((tier) => [tier.code, tier.attendance, tier.priceMinor])).toEqual([
      ['full_week', 'all_sessions', 32_000],
      ['single_day', 'chosen_sessions', 7_500],
    ]);
    expect(options.addons.map((addon) => [addon.code, addon.selection, addon.capacity])).toEqual([
      ['lunch', 'per_session', null],
      ['early_drop_off', 'per_session', null],
      ['friday_trophy_photo', 'per_registration', 6],
    ]);
    expect(options.uniform).toMatchObject({
      name: 'Camp jersey',
      sizes: ['Youth S', 'Youth M', 'Youth L'],
      priceMinor: 2_200,
    });
  });

  it('SPK-REG-011: an approved waiver version is required on the offerings; one acceptance came from paper and one child has none', async () => {
    const versions = await t.app
      .get(PoliciesService)
      .list(manager, { kind: 'waiver', key: WAIVER_KEY, limit: 10 });
    expect(versions.items).toEqual([expect.objectContaining({ approvalStatus: 'approved' })]);
    const waivers = t.app.get(WaiversService);
    const required = await waivers.offeringRequiredWaivers(
      manager,
      idIn(first.demo.tourLinks['camp']),
    );
    expect(JSON.stringify(required)).toContain(WAIVER_KEY);

    const paper = await waivers.personWaivers(
      desk,
      idIn(first.demo.tourLinks['paperWaiverPerson']),
    );
    expect(paper.waivers[0]).toMatchObject({
      policyKey: WAIVER_KEY,
      status: 'current',
      acceptance: { method: 'paper', paperDatedOn: '2026-11-09' },
    });
    const missing = await waivers.personWaivers(
      desk,
      idIn(first.demo.tourLinks['missingWaiverPerson']),
    );
    expect(missing.waivers[0]).toMatchObject({ status: 'missing', acceptance: null });
  });

  it('SPK-RESULT-003, SPK-COMP-006: standings are populated, a division is full, one team waits and one holds an open place offer', async () => {
    const seasonId = idIn(first.demo.tourLinks['season']);
    const divisions = await t.app.get(SeasonsService).listDivisions(league, seasonId);
    expect(divisions.map((d) => [d.name, d.entryCount]).sort()).toEqual([
      ['Premier', 4],
      ['Recreational', 4],
    ]);
    for (const division of divisions) {
      const table = await t.app
        .get(StandingsService)
        .get(league, seasonId, { divisionId: division.id });
      expect(table.rows).toHaveLength(4);
      // Five published results per division: ten team appearances.
      expect(table.rows.reduce((played, row) => played + row.played, 0)).toBe(10);
      expect(table.rows[0]?.points).toBeGreaterThan(0);
    }

    const lists = await t.app.get(TeamWaitlistService).seasonLists(league, seasonId, {});
    const premier = lists.lists.find((list) => list.entries.length > 0);
    // Four placed, a fifth place added and held by the open offer: nothing is free.
    expect(premier).toMatchObject({ capacity: 5, placed: 4, freePlaces: 0 });
    expect(premier?.entries.map((e) => [e.position, e.teamName, e.openOffer?.status])).toEqual([
      [1, 'Canyon Comets', 'offered'],
      [2, 'Sunset Strikers', undefined],
    ]);
  });

  it('SPK-SCHED-010: the competition is public and the facility schedule is enabled; the public reads answer without sign-in', async () => {
    const seasonCode = (first.demo.publicLinks['publicStandings'] ?? '').split('/')[4];
    const facilityCode = (first.demo.publicLinks['publicSchedule'] ?? '').split('/')[4];
    const season = await t.http.get(`/v1/public/dev/seasons/${seasonCode}`);
    expect(season.status).toBe(200);
    expect(season.body).toMatchObject({
      competitionName: 'Friday night league',
      seasonName: 'Winter season',
    });
    const publicDivisions = season.body.divisions as Array<{ fixtures: Json[]; standings: Json[] }>;
    expect(publicDivisions).toHaveLength(2);
    expect(publicDivisions[0]?.fixtures).toHaveLength(12);
    expect(publicDivisions[0]?.standings).toHaveLength(4);
    expect(publicDivisions[0]?.fixtures.filter((f) => f['status'] === 'played')).toHaveLength(5);

    // The lobby display of the day: the class of today, by field.
    const day = await t.http.get(`/v1/public/dev/schedule/${facilityCode}`);
    expect(day.status).toBe(200);
    expect((day.body.entries as Json[]).length).toBeGreaterThan(0);
    expect(day.body.fields).toEqual(expect.arrayContaining(['Field 1 north half']));
    const directory = await t.http.get('/v1/public/dev/directory');
    expect(directory.status).toBe(200);
    // The second competition is still private: only one is listed.
    expect(directory.body.competitions).toHaveLength(1);
    expect(directory.body.schedules).toHaveLength(1);
    // The same season by its record id opens nothing publicly.
    const byId = await t.http.get(`/v1/public/dev/seasons/${idIn(first.demo.tourLinks['season'])}`);
    expect(byId.status).toBe(404);
  });

  it('SPK-COND-005: a rental has a group roster with joined members, one of them without a waiver, and open invitations', async () => {
    const roster = await t.app
      .get(BookingRostersService)
      .roster(desk, idIn(first.demo.tourLinks['rentalRoster']));
    expect(roster.counts).toEqual({ joined: 2, invited: 2, waiverOutstanding: 1 });
    expect(roster.members.filter((m) => m.status === 'joined')).toHaveLength(2);
    expect(roster.members.filter((m) => m.invitation?.status === 'pending')).toHaveLength(2);
  });

  it('SPK-PAY-016: the register session has an open-amount line below the ceiling, one approved above it and one still waiting', async () => {
    const sessionId = idIn(first.demo.tourLinks['registerSession']);
    const lines = await t.app.get(PosOpenAmountService).listForSession(desk, sessionId, {
      limit: 50,
    });
    const summary = lines.items
      .map((l) => [
        l.reasonCategory,
        l.amountMinor,
        l.approvalRequired,
        l.approval !== null,
        l.saleStatus,
      ])
      .sort((a, b) => Number(a[1]) - Number(b[1]));
    expect(summary).toEqual([
      ['lost_key', 1_500, false, false, 'paid'],
      ['one_off_service', 9_000, true, false, 'open'],
      ['field_damage_fee', 12_000, true, true, 'paid'],
    ]);
    // The approval names a second person, never the one who entered the line.
    const approved = lines.items.find((l) => l.approval !== null);
    expect(approved?.approval?.approvedByPersonId).toBe(manager.personId);
    expect(approved?.enteredByPersonId).toBe(desk.personId);
    // The sale that waits is the one the tour opens.
    expect(lines.items.find((l) => l.saleStatus === 'open')?.saleId).toBe(
      idIn(first.demo.tourLinks['openAmountSale']),
    );
  });

  it('SPK-COMMS-009: the season has a message schedule with one sent, one skipped and two waiting for confirmation', async () => {
    const schedule = await t.app
      .get(MessageScheduleService)
      .schedule(league, { type: 'season', id: idIn(first.demo.tourLinks['season']) });
    expect(schedule.sequences.map((s) => s.name)).toEqual(['League season messages']);
    expect(schedule.messages.map((m) => m.status).sort()).toEqual([
      'needs_confirmation',
      'needs_confirmation',
      'sent',
      'skipped',
    ]);
    const sent = schedule.messages.find((m) => m.status === 'sent');
    // Sent to the people of the eight approved teams (captains and players).
    expect(sent?.delivery?.recipientCount).toBeGreaterThanOrEqual(32);
  });

  it('SPK-COMMS-010 (proposed, PA-12): the family and its coach have a short conversation about the next game, the team has a coach post with an event card, and the staff coach has a family waiting for an answer', async () => {
    const parentReads = await as('dev-parent');
    const mine = await parentReads<{
      items: {
        id: string;
        kind: string;
        contextName: string;
        viewerSide: string;
        messageCount: number;
        unreadCount: number;
      }[];
    }>('/v1/me/message-threads');
    const direct = mine.items.find((thread) => thread.kind === 'direct');
    expect(direct).toMatchObject({
      contextName: 'Desert Foxes U9',
      viewerSide: 'family',
      messageCount: 3,
    });
    const messages = await parentReads<{
      items: {
        mine: boolean;
        body: string;
        about: { type: string; title: string } | null;
        readByOtherSide: boolean | null;
      }[];
    }>(`/v1/message-threads/${direct?.id}/messages`);
    expect(messages.items.map((m) => [m.mine, m.body])).toEqual([
      [true, COACH_MESSAGES_DEMO.familyQuestion],
      [false, COACH_MESSAGES_DEMO.coachAnswer],
      [true, COACH_MESSAGES_DEMO.familyThanks],
    ]);
    // The conversation starts with the game it is about, and the coach has read it.
    expect(messages.items[0]?.about).toMatchObject({ type: 'fixture' });
    expect(messages.items[0]?.about?.title).toContain('Desert Foxes U9');
    expect(messages.items[2]?.readByOtherSide).toBe(true);

    // The team's thread: the coach's post to everyone, with the game as its event card.
    const team = mine.items.find((thread) => thread.kind === 'team');
    expect(team).toMatchObject({ contextName: 'Desert Foxes U9', messageCount: 1 });
    const posts = await parentReads<{
      items: { body: string; authorSide: string; about: { type: string } | null }[];
    }>(`/v1/message-threads/${team?.id}/messages`);
    expect(posts.items).toMatchObject([
      { body: COACH_MESSAGES_DEMO.teamPost, authorSide: 'coach', about: { type: 'fixture' } },
    ]);

    // The coach workspace of the staff app: the team's thread and a family's unread message.
    const coachReads = await as('dev-coach');
    const coached = await coachReads<{
      items: { kind: string; contextName: string; unreadCount: number; viewerSide: string }[];
      unreadTotal: number;
    }>('/v1/me/message-threads?side=coach');
    expect(coached.items.map((thread) => [thread.kind, thread.contextName]).sort()).toEqual([
      ['direct', 'Hawks U10'],
      ['team', 'Hawks U10'],
    ]);
    expect(coached.unreadTotal).toBe(1);
  });

  it('tour issue 16: a competition with a season open or in play is active; the cup still being planned stays a draft', async () => {
    const leagueReads = await as('dev-league');
    type Competition = { id: string; name: string; status: string };
    type Season = { status: string };
    const competitions = await leagueReads<Competition[]>('/v1/competitions');
    expect(competitions.length).toBeGreaterThan(1);
    for (const competition of competitions) {
      const seasons = await leagueReads<Season[]>(`/v1/seasons?competitionId=${competition.id}`);
      const inPlay = seasons.some((s) => s.status === 'open' || s.status === 'active');
      expect(`${competition.name}: ${competition.status}`).toBe(
        `${competition.name}: ${inPlay ? 'active' : 'draft'}`,
      );
    }
  });

  it('tour issue 14 (§4.10, SPK-RESULT-001): the family can open every game its teams played this season and read its result, since the players joined when the season started', async () => {
    const parentReads = await as('dev-parent');
    const now = t.clock.now().getTime();
    const from = new Date(now - 60 * 86_400_000).toISOString();
    const to = new Date(now).toISOString();
    type Game = { id: string; status: string };
    const games = await parentReads<Game[]>(`/v1/me/fixtures?from=${from}&to=${to}`);
    expect(games.filter((g) => g.status === 'played').length).toBeGreaterThan(0);
    for (const game of games) {
      // Each read answers 200 (`as` asserts it): no game of the family's own teams is refused.
      await parentReads(`/v1/fixtures/${game.id}`);
      await parentReads(`/v1/fixtures/${game.id}/results`);
    }
  });

  it("game answers and game day (M 1b, 1h, 1i, 3d): the family's game has enough to play and a gate, today is back to back with a walk time, and the clinic names its coach", async () => {
    const parentReads = await as('dev-parent');
    const child = first.child.personId;
    const now = t.clock.now().getTime();
    const from = new Date(now - 12 * 3_600_000).toISOString();
    const to = new Date(now + 12 * 3_600_000).toISOString();

    // M 1i: today's game carries the number the rule set asks for, and enough players are going.
    type Game = {
      playersNeeded: number | null;
      home: { teamName: string; availability: { available: number; tentative: number } };
      venue: { facilityId: string; resources: Array<{ id: string; name: string }> } | null;
    };
    const games = await parentReads<Game[]>(`/v1/me/fixtures?from=${from}&to=${to}`);
    const game = games.find((g) => g.home.teamName === 'Desert Foxes U9');
    expect(game?.playersNeeded).toEqual(expect.any(Number));
    expect(game?.home.availability.available).toBeGreaterThanOrEqual(game?.playersNeeded ?? 99);
    // DEC-064 on in the demo: a teammate's "maybe" is among the answers.
    expect(game?.home.availability.tentative).toBeGreaterThan(0);

    // M 1b: the game's field is reached through a gate with a map pin.
    type Wayfinding = {
      gates: Array<{ id: string; name: string; latitude: number; longitude: number }>;
      spaces: Array<{ resourceId: string; name: string; gateId: string | null }>;
      walkTimes: Array<{ fromResourceId: string | null; toResourceId: string; minutes: number }>;
      availableActions: string[];
    };
    const wayfinding = await parentReads<Wayfinding>(
      `/v1/facilities/${first.facility.id}/wayfinding`,
    );
    expect(wayfinding.availableActions).toEqual([]);
    const field = game?.venue?.resources[0];
    expect(field?.name).toBe('Field 2');
    const fieldGate = wayfinding.spaces.find((s) => s.resourceId === field?.id)?.gateId;
    expect(wayfinding.gates.find((g) => g.id === fieldGate)).toEqual(
      expect.objectContaining({ name: 'Gate B', latitude: 36.114647, longitude: -115.172813 }),
    );

    // M 1h: two family sessions today, one ending as the other starts, at two spaces the
    // facility has a walk recorded between (the calendar names a space by its label).
    type Item = { place: string | null; start: string; end: string; personId: string };
    const calendar = await parentReads<{ items: Item[] }>(
      `/v1/me/family-calendar?from=${from}&to=${to}`,
    );
    const training = calendar.items.find((i) => i.place === 'Field 1 north half');
    const skills = calendar.items.find((i) => i.place === 'Court');
    expect(training && skills).toBeTruthy();
    expect(training?.personId).not.toBe(skills?.personId);
    const gap = Date.parse(skills?.start ?? '') - Date.parse(training?.end ?? '');
    expect(gap).toBeGreaterThanOrEqual(0);
    expect(gap).toBeLessThan(45 * 60_000);
    const spaceId = (name: string) => wayfinding.spaces.find((s) => s.name === name)?.resourceId;
    const ends = [spaceId('Field 1 north half'), spaceId('Court')];
    expect(
      wayfinding.walkTimes.find(
        (w) => ends.includes(w.fromResourceId ?? '') && ends.includes(w.toResourceId),
      )?.minutes,
    ).toBe(4);

    // M 3d: the clinic names its coach, who also coaches the child's team; name only.
    const listed = await parentReads<{ items: Array<{ id: string; name: string }> }>(
      '/v1/offerings?limit=100',
    );
    const clinic = listed.items.find((o) => o.name === 'Futsal Skills Clinic');
    const coaches = await parentReads<{ coaches: Json[] }>(`/v1/offerings/${clinic?.id}/coaches`);
    expect(coaches.coaches).toEqual([
      {
        displayName: 'Ana Sample-Ruiz',
        sessionCount: expect.any(Number),
        coachesTeamsOf: [{ personId: child, teamName: 'Desert Foxes U9' }],
      },
    ]);
  });

  it("people and account (M 3e, M 4c, M 5c; PA-20, PA-21): Maya's colour is chosen, one of her care notes is left off the check-in flags, results are off, Leo is muted and quiet hours are on", async () => {
    const parentReads = await as('dev-parent');
    const maya = first.child.personId;

    // M 3e: a colour chosen by the family, read with the names every screen reads.
    const names = await parentReads<{ items: Array<{ personId: string; colour: string | null }> }>(
      `/v1/person-names?ids=${maya}`,
    );
    expect(names.items).toEqual([expect.objectContaining({ personId: maya, colour: 'pink' })]);

    // M 5c: three notes, one of them left off the flags (this read is the family's own, audited).
    const notes = await parentReads<{
      notes: Array<{ kind: string; body: string; flagAtCheckIn: boolean }>;
    }>(`/v1/people/${maya}/care-notes`);
    expect(notes.notes.map((n) => [n.kind, n.flagAtCheckIn])).toEqual([
      ['allergy', true],
      ['care_instruction', true],
      ['care_instruction', false],
    ]);
    expect(notes.notes.at(-1)?.body).toMatch(/^Asthma/);

    // M 4c: topics, a muted child and quiet hours on the facility's clock.
    type Settings = {
      topics: Array<{ topic: string; enabled: boolean; locked: boolean }>;
      participants: Array<{ personId: string; muted: boolean }>;
      quietHours: { enabled: boolean; start: string; end: string; timezone: string | null };
    };
    const settings = await parentReads<Settings>('/v1/me/notification-settings');
    expect(Object.fromEntries(settings.topics.map((x) => [x.topic, x.enabled]))).toEqual({
      changes: true,
      reminders: true,
      coach_requests: true,
      results: false,
      new_programs: true,
    });
    expect(settings.participants.find((p) => p.personId === maya)?.muted).toBe(false);
    expect(settings.participants.filter((p) => p.muted)).toHaveLength(1);
    expect(settings.quietHours).toMatchObject({
      enabled: true,
      start: '21:00',
      end: '07:00',
      timezone: first.facility.timezone,
    });
  });

  it('gives each staff role rows on its main screens and the seeded parent a populated app', async () => {
    const seasonId = idIn(first.demo.tourLinks['season']);
    const facility = first.facility.id;
    const deskReads = await as('dev-desk');
    const queue = await deskReads<{ items: Json[] }>('/v1/applications?status=awaiting_review');
    expect(queue.items).toHaveLength(2);
    const rentals = await deskReads<{ items: Json[] }>(
      `/v1/bookings?kind=rental&facilityId=${facility}`,
    );
    // Three from the rentals seed and the regular Saturday renter of the staff schedule (S 5a).
    expect(rentals.items).toHaveLength(4);
    const payments = await deskReads<{ items: Array<{ status: string }> }>(
      '/v1/payments?limit=100',
    );
    expect(payments.items.map((p) => p.status)).toEqual(
      expect.arrayContaining(['succeeded', 'failed', 'unknown']),
    );
    const uniforms = await deskReads<Json[]>(
      `/v1/uniform-orders?offeringId=${idIn(first.demo.tourLinks['camp'])}`,
    );
    expect(uniforms).toHaveLength(2);

    const leagueReads = await as('dev-league');
    // The adult league, the cup being planned, and the parent app's youth league (parent-core).
    expect(await leagueReads<Json[]>('/v1/competitions')).toHaveLength(3);
    const awaiting = await leagueReads<{ items: Json[] }>(
      `/v1/seasons/${seasonId}/result-revisions?status=submitted`,
    );
    expect(awaiting.items).toHaveLength(2);
    const disputes = await leagueReads<{ items: Json[] }>(`/v1/disputes?seasonId=${seasonId}`);
    expect(disputes.items).toHaveLength(1);
    const drafts = await leagueReads<Json[]>(`/v1/schedule-drafts?facilityId=${facility}`);
    // Two from the league seed, and the staff schedule's make-up and clinic drafts (S 1b).
    expect(drafts).toHaveLength(4);

    const adminReads = await as('dev-admin');
    expect((await adminReads<{ items: Json[] }>('/v1/message-templates')).items).toHaveLength(4);
    expect((await adminReads<{ items: Json[] }>('/v1/reports/runs')).items.length).toBeGreaterThan(
      0,
    );
    const waiting = await adminReads<Json[]>(
      `/v1/waitlist-entries?offeringId=${idIn(first.demo.tourLinks['waitlist'])}`,
    );
    expect(waiting).toHaveLength(1);
    // Finance has exceptions to work: the unknown payment and the cancellation to settle. The
    // league manager has the dispute to decide (SPK-RESULT-005). The front desk has the family's
    // own request, the camp week it asks to cancel (SPK-SUPPORT-002).
    const exceptions = await adminReads<{ items: Array<{ category: string }> }>(
      '/v1/exceptions?status=open&limit=100',
    );
    expect(exceptions.items.map((e) => e.category).sort()).toEqual([
      'competition.dispute_open',
      'enrollment.cancellation_consequence_pending',
      'finance.unknown_payment_outcome',
      'support.customer_request_waiting',
    ]);

    // The general manager signs in like the others and sees what the five roles above cannot:
    // the finance queue, the refund in flight, the stored sales report and the facilities work.
    const managerAccount = first.demo.accounts[0];
    const minted = await t.http
      .post('/v1/dev/tokens')
      .send({ accountId: managerAccount?.accountId });
    expect(minted.status).toBe(201);
    const managerHeader = { Authorization: `Bearer ${minted.body.token as string}` };
    const managerRead = async <T>(path: string): Promise<T> => {
      const res = await t.http.get(path).set(managerHeader);
      expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(200);
      return res.body as T;
    };
    const refunds = await managerRead<{ items: Array<{ status: string }> }>('/v1/refunds?limit=10');
    expect(refunds.items.map((r) => r.status)).toEqual(['processing']);
    const runs = await managerRead<{ items: Array<{ reportKey: string }> }>('/v1/reports/runs');
    expect(runs.items.map((r) => r.reportKey).sort()).toEqual([
      'outstanding_obligations',
      'registration_funnel',
      'sales_by_product_line',
    ]);
    const tasks = await managerRead<{ items: Json[] }>(
      `/v1/maintenance-tasks?facilityId=${facility}`,
    );
    // The torn net on Field 3, and the field crew's three tasks (demo/staff-crew.ts, Phase 8).
    expect(tasks.items).toHaveLength(4);
    const closures = await managerRead<Json[]>(`/v1/closures?facilityId=${facility}`);
    // The planned Field 3 closure, and Field 4 closed for its repair during the busy hour that
    // Today shows (demo/staff-today.ts; the clock of this suite is inside opening hours), and
    // tomorrow's Field 4 repair on the week by use (demo/staff-schedule.ts).
    expect(closures).toHaveLength(3);

    // "My assignments" of the coach and the official.
    const coachReads = await as('dev-coach');
    type Mine = { items: Array<{ assignment: { status: string } }> };
    const coach = await coachReads<Mine>('/v1/me/assignments');
    // demo/assignments.ts: today's class and the futsal club accepted, next week's class offered;
    // demo/staff-coach.ts: the Sunday class the coach declined (the swap to approve), and Little
    // Kickers now when the coach is free at the seed's clock.
    expect(coach.items.map((a) => a.assignment.status).sort()).toEqual(
      expect.arrayContaining(['accepted', 'accepted', 'declined', 'offered']),
    );
    const officialReads = await as('dev-official');
    const official = await officialReads<Mine>('/v1/me/assignments');
    // The next league night (accepted and offered), and the request for the coach's game today
    // (demo/staff-crew.ts, Phase 8).
    expect(official.items.map((a) => a.assignment.status).sort()).toEqual([
      'accepted',
      'offered',
      'offered',
    ]);

    // The seeded parent: a class today, a team, an amount owed, a waiver to accept, notices in
    // the inbox, an invitation to a rental roster and a register receipt.
    const parent = first.accounts.find((a) => a.subject === 'dev-parent');
    const parentReads = await as('dev-parent');
    const child = first.child.personId;
    const enrollments = await parentReads<{ items: Array<{ status: string }> }>(
      `/v1/enrollments?participantPersonId=${child}`,
    );
    // The term class, plus the front desk's training today and camp week (front-desk.ts: the desk
    // scans this same family). The camp week may already be cancelled by the refund the desk shows.
    expect(enrollments.items.filter((e) => e.status === 'confirmed').length).toBeGreaterThanOrEqual(
      2,
    );
    const from = new Date(t.clock.now().getTime() - 12 * 3_600_000).toISOString();
    const to = new Date(t.clock.now().getTime() + 12 * 3_600_000).toISOString();
    const calendar = await parentReads<{ items: Json[] }>(
      `/v1/me/family-calendar?from=${from}&to=${to}`,
    );
    expect(calendar.items.length).toBeGreaterThan(0);
    // The parent's own team and the child's youth team (parent-core).
    expect(await parentReads<Json[]>('/v1/me/team-entries')).toHaveLength(2);
    const owed = await parentReads<{
      items: Array<{ status: string; totals: { remainingMinor: number } }>;
    }>(`/v1/obligations?debtorPersonId=${parent?.personId}&status=open`);
    // The register's amount owed and the front desk's two league instalments (front-desk.ts).
    expect(owed.items.map((o) => o.totals.remainingMinor).sort((a, b) => a - b)).toEqual([
      2_200, 4_000, 4_000,
    ]);
    // Money at the point of paying (money-at-paying.ts): two saved cards, the Visa the default,
    // and Maya's league fee can be split into the installment policy's plan.
    const cards = await parentReads<{
      items: Array<{ brand: string; last4: string; isDefault: boolean; status: string }>;
    }>('/v1/me/payment-methods');
    expect(cards.items.map((c) => [c.brand, c.last4, c.isDefault, c.status])).toEqual([
      ['visa', '4242', true, 'active'],
      ['mastercard', '8810', false, 'active'],
    ]);
    const childFees = await parentReads<{
      items: Array<{ id: string; description: string }>;
    }>(`/v1/obligations?debtorPersonId=${child}&status=open`);
    const leagueFee = childFees.items.find((o) => o.description === 'Spring Rec League');
    expect(leagueFee).toBeDefined();
    const plan = await parentReads<{
      available: boolean;
      option: { count: number; schedule: Array<{ amountMinor: number }> } | null;
    }>(`/v1/obligations/${leagueFee?.id}/installment-options`);
    expect(plan.available).toBe(true);
    expect(plan.option?.schedule.map((s) => s.amountMinor)).toEqual([4_000, 4_000, 4_000]);
    // A past payment of hers opens as a receipt, and the year as a summary (SPK-PAY-019, PA-17):
    // both are made from the recorded payment and name nobody.
    const paidOnes = await parentReads<{ items: Array<{ id: string }> }>(
      '/v1/me/payments?status=succeeded',
    );
    expect(paidOnes.items.length).toBeGreaterThan(0);
    const pastPayment = paidOnes.items[0]?.id as string;
    const documents = t.app.get(MoneyDocumentsService, { strict: false });
    const dana = await principal('dev-parent');
    const keyOf = (path: string) => path.replace(/^.*\?key=/u, '');
    const receiptLink = await documents.receiptLink(dana, pastPayment, {}, null);
    const receipt = pdfShownText(
      (await documents.open(receiptLink.id, keyOf(receiptLink.path))).body,
    );
    expect(receipt).toContain('Receipt');
    expect(receipt).toContain(`Reference ${pastPayment}`);
    const year = Number(localDateOf(DEMO_TIMEZONE, t.clock.now()).slice(0, 4));
    const yearLink = await documents.yearSummaryLink(dana, dana.personId as string, { year }, null);
    const yearText = pdfShownText((await documents.open(yearLink.id, keyOf(yearLink.path))).body);
    expect(yearText).toContain(`Payment summary ${year}`);
    expect(yearText).toContain(`Reference ${pastPayment}`);
    expect([...receipt, ...yearText].join('\n')).not.toContain('Ortiz');
    const waivers = await parentReads<{ waivers: Array<{ status: string }> }>(
      `/v1/people/${child}/waivers`,
    );
    expect(waivers.waivers).toEqual([expect.objectContaining({ status: 'missing' })]);
    expect((await parentReads<{ items: Json[] }>('/v1/me/inbox')).items.length).toBeGreaterThan(0);
    expect(await parentReads<Json[]>('/v1/me/booking-roster-invitations')).toHaveLength(1);
    expect((await parentReads<{ items: Json[] }>('/v1/me/pos-receipts')).items).toHaveLength(1);
  });

  it('tour issue 2-3 (SPK-SCHED-001, SPK-ENTRY-001): the class running now reserves a space, so Today counts it in use, and the children the coach sees arrived and checked in at the desk', async () => {
    const managerRead = await as('demo-manager');
    const facility = first.facility.id;
    const now = t.clock.now().getTime();
    type Session = {
      sessionId: string;
      offeringName: string;
      scheduledStart: string;
      scheduledEnd: string;
      schedulingEventId: string | null;
      location: { source: string; resources: Array<{ id: string; name: string | null }> };
    };
    const day = await managerRead<{ items: Session[] }>(
      `/v1/sessions?facilityId=${facility}&from=${new Date(now - 3_600_000).toISOString()}&to=${new Date(now + 3_600_000).toISOString()}&limit=100`,
    );
    const kickers = day.items.find((s) => s.offeringName === 'Little Kickers');
    expect(kickers).toBeDefined();
    expect(Date.parse(kickers!.scheduledStart)).toBeLessThanOrEqual(now);
    expect(Date.parse(kickers!.scheduledEnd)).toBeGreaterThan(now);
    // The space is the scheduling event's: the court, or the first other space free for it.
    expect(kickers!.schedulingEventId).not.toBeNull();
    expect(kickers!.location.source).toBe('scheduling_event');
    expect(kickers!.location.resources).toHaveLength(1);
    const event = await managerRead<{ status: string; kind: string; resourceIds: string[] }>(
      `/v1/events/${kickers!.schedulingEventId}`,
    );
    expect(event).toMatchObject({ status: 'published', kind: 'session' });
    expect(event.resourceIds).toEqual([kickers!.location.resources[0]!.id]);

    // The ten the coach marked here or late are facility arrivals today (the Today "Checked in"
    // tile reads this count) and are checked in to the session.
    const occupancy = await managerRead<{ arrivals: { people: number } }>(
      `/v1/facilities/${facility}/occupancy`,
    );
    expect(occupancy.arrivals.people).toBeGreaterThanOrEqual(10);
    const admitted = await t.db
      .selectFrom('session_checkins')
      .select(['person_id'])
      .where('activity_id', '=', kickers!.sessionId)
      .where('status', '=', 'admitted')
      .execute();
    expect(admitted).toHaveLength(10);
  });

  it('tour issue 2-10 (SPK-REG-002, SPK-REG-003): a class named for ages 8 to 12 is in a program with that age band, so a 6-year-old is not eligible and an 8-year-old is', async () => {
    const parentReads = await as('dev-parent');
    type Listed = { items: Array<{ id: string; name: string }> };
    const offerings = await parentReads<Listed>('/v1/offerings?limit=100');
    const named = offerings.items.filter((o) => /\(ages \d+ to \d+\)/.test(o.name));
    expect(named.map((o) => o.name).sort()).toEqual([
      'Futsal club (ages 7 to 12)',
      'Goalkeeper clinic (ages 8 to 12)',
      'Mini kickers (ages 5 to 8)',
      'Skills academy (ages 8 to 12)',
    ]);
    const clinic = named.find((o) => o.name.startsWith('Goalkeeper clinic'))!;
    // The parent's two children: Leo (younger than 8) and Maya (8).
    const me = await parentReads<{ authorities: Array<{ subjectPersonId: string }> }>('/v1/me');
    const children = me.authorities.map((a) => a.subjectPersonId);
    const people = await Promise.all(
      children.map((id) => parentReads<{ id: string; givenName: string }>(`/v1/people/${id}`)),
    );
    const leo = people.find((p) => p.givenName === 'Leo')!;
    const maya = people.find((p) => p.givenName === 'Maya')!;
    type Options = {
      participants: Array<{
        personId: string;
        intents: Array<{ intent: string; eligibility: { eligible: boolean } }>;
      }>;
    };
    const options = await parentReads<Options>(
      `/v1/offerings/${clinic.id}/registration-options?participantPersonIds=${leo.id},${maya.id}`,
    );
    const youth = (personId: string) =>
      options.participants
        .find((p) => p.personId === personId)
        ?.intents.find((i) => i.intent === 'youth')?.eligibility.eligible;
    expect(youth(leo.id)).toBe(false);
    expect(youth(maya.id)).toBe(true);
  });

  it('tour issue 2-12 (SPK-PAY-009): the Ortiz household owes each league fee once, whole or in instalments, never both', async () => {
    const parentReads = await as('dev-parent');
    const me = await parentReads<{
      person: { id: string };
      authorities: Array<{ subjectPersonId: string }>;
    }>('/v1/me');
    const debtors = [me.person.id, ...me.authorities.map((a) => a.subjectPersonId)];
    type Owed = { items: Array<{ description: string; totals: { remainingMinor: number } }> };
    const open = (
      await Promise.all(
        debtors.map((id) => parentReads<Owed>(`/v1/obligations?debtorPersonId=${id}&status=open`)),
      )
    ).flatMap((page) => page.items);
    // A fee's league is the first part of its description ("Spring Rec League · instalment …").
    const leagues = new Map<string, string[]>();
    for (const o of open) {
      const [what, part] = o.description.split(' · ');
      if (!what?.includes('League') && !what?.includes('league')) continue;
      leagues.set(what, [
        ...(leagues.get(what) ?? []),
        part?.startsWith('instalment') ? 'part' : 'whole',
      ]);
    }
    for (const [league, kinds] of leagues) {
      expect(new Set(kinds).size, `${league}: ${kinds.join(', ')}`).toBe(1);
    }
    // Maya's Spring Rec League fee is owed whole ($120); the Fall youth league in instalments.
    expect(leagues.get('Spring Rec League')).toEqual(['whole']);
    expect(leagues.get('Fall youth league')).toEqual(['part', 'part']);
    const total = open.reduce((sum, o) => sum + o.totals.remainingMinor, 0);
    // 120.00 + 2 x 40.00 + the 22.00 jersey: what the household really owes.
    expect(total).toBe(12_000 + 8_000 + 2_200);
  });

  it("tour issue 3-9 (SPK-REG-010, SPK-PAY-005): Maya's camp week and Dana's request to cancel it are the camp's own Week 2, dated by that week", async () => {
    const parentReads = await as('dev-parent');
    const child = first.child.personId;
    const camp = (
      await t.db
        .selectFrom('offerings')
        .select(['id', 'name', 'starts_on', 'ends_on'])
        .where('name', 'like', 'Winter Break Camp%')
        .orderBy('starts_on')
        .execute()
    ).map((o) => ({
      ...o,
      starts_on:
        (o.starts_on as unknown) instanceof Date
          ? (o.starts_on as unknown as Date).toISOString().slice(0, 10)
          : String(o.starts_on).slice(0, 10),
    }));
    // One camp: its four weeks, and no second "week 2" a day apart.
    expect(camp.map((o) => o.name)).toEqual([
      'Winter Break Camp · Week 1',
      'Winter Break Camp · Week 2',
      'Winter Break Camp · Week 3',
      'Winter Break Camp · Week 4',
    ]);
    const week2 = camp[1]!;
    const mine = await parentReads<{ items: Array<{ offeringId: string }> }>(
      `/v1/enrollments?participantPersonId=${child}&offeringId=${week2.id}`,
    );
    expect(mine.items).toHaveLength(1);
    const requests = await parentReads<{ items: Array<{ title: string; description?: string }> }>(
      '/v1/me/cases?limit=50',
    );
    const request = requests.items.find((c) => c.title.startsWith('Cancel a week:'));
    expect(request?.title).toBe('Cancel a week: Winter Break Camp · Week 2');
    const [, m, d] = week2.starts_on.split('-').map(Number) as [number, number, number];
    const month = [
      'Jan',
      'Feb',
      'Mar',
      'Apr',
      'May',
      'Jun',
      'Jul',
      'Aug',
      'Sep',
      'Oct',
      'Nov',
      'Dec',
    ][m - 1];
    const stored = await t.db
      .selectFrom('cases')
      .select('description')
      .where('title', '=', 'Cancel a week: Winter Break Camp · Week 2')
      .executeTakeFirstOrThrow();
    expect(stored.description).toContain(`the week of ${month} ${d}`);
  });

  it('tour issue 4-3 (SPK-COND-003): every party on the day timeline is a party booking the Parties list shows, paid and confirmed', async () => {
    const managerReads = await as('demo-manager');
    const parties = await managerReads<{
      items: Array<{
        status: string;
        guestCount: number | null;
        occurrences: Array<{ eventId: string | null }>;
      }>;
    }>(`/v1/bookings?kind=party&limit=50`);
    // This afternoon's Chen party and Sofia's birthday in the busy hour, at least.
    expect(parties.items.length).toBeGreaterThanOrEqual(2);
    expect(parties.items.every((b) => b.status === 'confirmed' && (b.guestCount ?? 0) > 0)).toBe(
      true,
    );
    const booked = new Set(parties.items.flatMap((b) => b.occurrences.map((o) => o.eventId)));
    const partyEvents = await t.db
      .selectFrom('events')
      .select(['id', 'title'])
      .where('kind', '=', 'party')
      .where('status', '<>', 'canceled')
      .execute();
    expect(partyEvents.length).toBeGreaterThanOrEqual(2);
    // No party on the timeline that is not a booking (a bare scheduling event is not listed).
    expect(partyEvents.filter((e) => !booked.has(e.id)).map((e) => e.title)).toEqual([]);
  });

  it('PA-18, PA-19 (proposed): the desk holds a slot, a call about the open waitlist offer is logged, and a child of the next class is noted not coming', async () => {
    const now = t.clock.now().getTime();
    // SPK-SCHED-011: one live hold, placed by the desk, on a space of the facility.
    const holds = await t.app.get(SlotHoldsService).list(desk, {
      facilityId: first.facility.id,
      start: new Date(now - 86_400_000).toISOString(),
      end: new Date(now + 6 * 86_400_000).toISOString(),
    });
    expect(holds.items).toHaveLength(1);
    expect(holds.items[0]).toMatchObject({
      purpose: DESK_RULES_DEMO.holdPurpose,
      status: 'active',
      mine: true,
    });
    expect(new Date(holds.items[0]?.expiresAt ?? 0).getTime()).toBeGreaterThan(now);

    // SPK-SUPPORT-004: the class's offer in flight has one call about it, nobody answered.
    const offeringId = idIn(first.demo.tourLinks['waitlist']);
    const queue = await t.app.get(WaitlistService).list(manager, { offeringId });
    const offer = queue
      .find((e) => e.status === 'offered')
      ?.offers.find((o) => o.status === 'offered');
    expect(offer).toBeDefined();
    const calls = await t.app.get(ContactLogService).list(desk, {
      subjectType: 'waitlist_offer',
      subjectIds: [offer?.id ?? ''],
      limit: 100,
    });
    expect(calls.items).toHaveLength(1);
    expect(calls.items[0]).toMatchObject({
      channel: 'phone',
      outcome: 'no_answer',
      retractedAt: null,
      subject: { type: 'waitlist_offer', id: offer?.id },
    });

    // SPK-ENTRY-009: one child of the class that starts within the hour and a half is not coming.
    const sessions = await t.app.get(SessionsService).list(manager, offeringId);
    const next = sessions.find((s) => {
      const start = new Date(s.scheduledStart).getTime();
      return s.status !== 'canceled' && start > now && start <= now + 90 * 60_000;
    });
    expect(next).toBeDefined();
    const notes = await t.app.get(ExpectedAbsencesService).list(desk, {
      activityType: 'session',
      activityId: next?.id ?? '',
      offeringId,
    });
    expect(notes.items).toHaveLength(1);
    expect(notes.items[0]).toMatchObject({
      reasonCode: 'illness',
      toldBy: 'guardian',
      withdrawnAt: null,
    });
  });
});

describe('demo dataset in the middle of the night (tour issue 2-3)', () => {
  it('SPK-SCHED-001: seeded at 1:30 AM, when the park is closed, no class runs now, the coach has the one of the next morning and nothing is refused', async () => {
    // 01:30 on a Saturday at the facility, outside the 07:00 to 23:00 opening hours.
    const t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      capabilities: [],
      clockStart: '2026-11-21T09:30:00Z',
    });
    try {
      const summary = await seedDemo(t.app);
      // The desk family's sessions today are left out too (front-desk.ts): their camp week and
      // the refund request on it are still built.
      expect(summary.demo.notCreated).toEqual([]);
      const request = await t.db
        .selectFrom('cases')
        .select('title')
        .where('title', 'like', 'Cancel a week:%')
        .execute();
      expect(request).toHaveLength(1);
      const kickers = await t.db
        .selectFrom('offerings')
        .select('id')
        .where('name', '=', 'Little Kickers')
        .executeTakeFirstOrThrow();
      const sessions = await t.db
        .selectFrom('offering_sessions')
        .select(['id', 'scheduled_start', 'scheduling_event_id'])
        .where('offering_id', '=', kickers.id)
        .execute();
      // 08:00 the same Saturday, in a space of its own.
      expect(sessions.map((s) => new Date(s.scheduled_start).toISOString())).toEqual([
        '2026-11-21T16:00:00.000Z',
      ]);
      expect(sessions[0]?.scheduling_event_id).not.toBeNull();
      const children = await t.db
        .selectFrom('enrollments')
        .select('id')
        .where('offering_id', '=', kickers.id)
        .execute();
      expect(children).toHaveLength(14);
      const coached = await t.db
        .selectFrom('assignments')
        .select(['kind', 'status'])
        .where('target_id', '=', sessions[0]!.id)
        .execute();
      expect(coached).toContainEqual({ kind: 'coach', status: 'accepted' });
      // Nobody came in or was marked before the class began.
      const marked = await t.db
        .selectFrom('attendance_observations')
        .select('id')
        .where('activity_id', '=', sessions[0]!.id)
        .execute();
      expect(marked).toEqual([]);
    } finally {
      await t.close();
    }
  }, 300_000);
});

describe('demo dataset late on a Sunday evening', () => {
  it("builds every part when today's class and tonight's rental are already over", async () => {
    // 23:30 on Sunday at the facility: the next class is next week, the unpaid rental moves on.
    const t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      capabilities: [],
      clockStart: '2026-11-16T07:30:00Z',
    });
    try {
      const summary = await seedDemo(t.app);
      expect(summary.demo.notCreated).toEqual([]);
      expect(Object.keys(summary.demo.tourLinks)).toHaveLength(16);
      const assignments = await t.db.selectFrom('assignments').select(['status']).execute();
      // demo/staff-coach.ts adds next Sunday's class: its duty manager (accepted), the coach's
      // decline and the replacement proposed for it (the swap); Little Kickers "now" would cross
      // midnight, so it is on the next morning, with its coach and its duty manager (accepted).
      // The coach's next game is tomorrow then, with its referee request (demo/staff-crew.ts).
      // The futsal clinic's next two sessions are coached by the Desert Foxes' coach, accepted
      // (demo/parent-register.ts, M 3d).
      expect(assignments.map((a) => a.status).sort()).toEqual([
        'accepted',
        'accepted',
        'accepted',
        'accepted',
        'accepted',
        'accepted',
        'accepted',
        'accepted',
        'declined',
        'offered',
        'offered',
        'offered',
        'proposed',
      ]);
    } finally {
      await t.close();
    }
  }, 300_000);
});

describe('demo dataset in December', () => {
  it('SPK-REG-002: every child still fits the age range of what they are registered for', async () => {
    // Children born on a fixed December day were a year too old from that day on, so the seed
    // stopped at the first registration ("is 9; requires at least 5 and at most 8").
    const t = await createTestApp({
      imports: DOMAIN_MODULES,
      principalResolver: 'module',
      capabilities: [],
      clockStart: '2026-12-23T18:20:00Z',
    });
    try {
      const summary = await seedDemo(t.app);
      expect(summary.demo.notCreated).toEqual([]);
      const enrollments = await t.db.selectFrom('enrollments').select('id').execute();
      expect(enrollments.length).toBeGreaterThan(10);
    } finally {
      await t.close();
    }
  }, 300_000);
});
