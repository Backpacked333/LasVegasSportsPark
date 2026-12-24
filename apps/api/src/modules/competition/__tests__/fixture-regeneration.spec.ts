import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drainOutboxChecked, staffPrincipal, type TestApp } from '../../../testing';
import {
  ClosuresService,
  EventsService,
  ScheduleDraftsService,
  at,
  createAppliedClosure,
  createScheduledEvent,
  seedPitchWithHalves,
  type PitchFixture,
} from '../../scheduling';
import {
  createCompetitionFixture,
  createDivisionFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
  type SeasonFixture,
} from '../testing/competition-fixtures';
import { adultCustomer, competitionTestApp, key, staffMember, type Actor } from './support';

const SEARCH = { maxCandidates: 4, timeLimitMs: 5000, seed: 1 };

describe('generating a schedule again, around what the calendar holds (SPK-FIX-001, SPK-FIX-002, SPK-FIX-005)', () => {
  let t: TestApp;
  let leagueManager: Actor;
  let schedulerPrincipal: ReturnType<typeof staffPrincipal>;
  let season: SeasonFixture;
  let competitionId: string;
  let drafts: ScheduleDraftsService;
  const slug = 'regeneration-park';

  beforeAll(async () => {
    t = await competitionTestApp({ capabilities: ['public_schedule'] });
    await t.db
      .updateTable('organizations')
      .set({ slug })
      .where('id', '=', t.organizationId)
      .execute();
    leagueManager = await staffMember(t, ['league_manager']);
    const scheduler = await staffMember(t, ['scheduler']);
    schedulerPrincipal = staffPrincipal(t.organizationId, ['scheduler'], {
      personId: scheduler.personId,
    });
    competitionId = await createCompetitionFixture(t, { name: 'Evening league', status: 'active' });
    season = await createSeasonFixture(t, {
      competitionId,
      name: 'Spring',
      status: 'active',
      startsOn: '2027-01-10',
      endsOn: '2027-04-30',
    });
    drafts = t.app.get(ScheduleDraftsService);
  });
  afterAll(async () => {
    await t.close();
  });

  const post = (path: string, body: object = {}) =>
    t.http.post(`/v1${path}`).set(leagueManager.header).set('Idempotency-Key', key()).send(body);
  const patch = (path: string, body: object) =>
    t.http.patch(`/v1${path}`).set(leagueManager.header).set('Idempotency-Key', key()).send(body);
  const get = (path: string) => t.http.get(`/v1${path}`).set(leagueManager.header);

  const field = (name: string): Promise<PitchFixture> =>
    seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name,
    });

  async function division(name: string, teams = 4): Promise<string> {
    const id = await createDivisionFixture(t, {
      seasonId: season.seasonId,
      name,
      criteria: { ageBand: { minAge: 18, maxAge: null } },
    });
    for (let i = 0; i < teams; i += 1) {
      const captain = await adultCustomer(t);
      await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: captain.personId,
        teamName: `${name} ${String.fromCharCode(65 + i)}`,
        divisionId: id,
      });
    }
    return id;
  }

  /** Four teams, one round robin, on three Saturday starts of one field. */
  async function specify(divisionId: string, pitch: PitchFixture, overrides: object = {}) {
    const res = await post(`/divisions/${divisionId}/fixture-specifications`, {
      name: 'League phase',
      facilityId: t.facilityId,
      gamesPerTeam: 3,
      opponentFrequency: 1,
      startsOn: '2027-01-16',
      endsOn: '2027-02-27',
      blackouts: [],
      minimumRestMinutes: 0,
      allowedStartTimes: [
        { weekday: 6, time: '09:00' },
        { weekday: 6, time: '11:00' },
        { weekday: 6, time: '13:00' },
      ],
      matchDurationMinutes: 60,
      requiredResourceIds: [pitch.pitchId],
      fairnessPreferences: [],
      ...overrides,
    });
    expect(res.status).toBe(201);
    return res.body as { id: string; revision: number };
  }

  const generate = (specificationId: string, body: object = {}) =>
    post(`/fixture-specifications/${specificationId}/generate`, {
      searchSettings: SEARCH,
      ...body,
    });

  const live = (divisionId: string) =>
    t.db
      .selectFrom('fixtures')
      .select(['id', 'status', 'scheduled_start'])
      .where('division_id', '=', divisionId)
      .where('status', '<>', 'canceled')
      .execute();

  const timesOf = (run: { proposal: { games: Array<{ scheduledStart: string | null }> } }) =>
    run.proposal.games
      .map((g) => g.scheduledStart)
      .filter((start): start is string => start !== null)
      .sort();

  it('SPK-COMP-004 / SPK-FIX-002: a team moved while its schedule is generated is either in the schedule or in the other division, never both', async () => {
    const pitch = await field('Moving field');
    const divisionId = await division('Moving');
    const other = await division('Moved to', 2);
    const spec = await specify(divisionId, pitch);
    const mover = await t.db
      .selectFrom('team_entries')
      .select(['id', 'revision'])
      .where('division_id', '=', divisionId)
      .orderBy('id')
      .executeTakeFirstOrThrow();
    const [run, moved] = await Promise.all([
      generate(spec.id),
      post(`/team-entries/${mover.id}/division`, {
        divisionId: other,
        expectedRevision: mover.revision,
        reason: 'Plays at the other level',
      }),
    ]);
    // neither command fails for having met the other: a database deadlock would answer 5xx
    expect(run.status, JSON.stringify(run.body)).toBeLessThan(500);
    expect([200, 409]).toContain(moved.status);
    if (moved.status === 409) {
      expect(moved.body).toMatchObject({ details: { code: 'ENTRY_HAS_GAMES' } });
    }
    const wrong = await t.db
      .selectFrom('fixtures as f')
      .innerJoin('team_entries as e', (join) =>
        join.on((eb) =>
          eb.or([
            eb('e.id', '=', eb.ref('f.home_entry_id')),
            eb('e.id', '=', eb.ref('f.away_entry_id')),
          ]),
        ),
      )
      .select('f.id')
      .where('f.division_id', '=', divisionId)
      .where('f.status', '<>', 'canceled')
      .where('e.division_id', '<>', divisionId)
      .execute();
    expect(wrong).toEqual([]);
  });

  it('SPK-FIX-002 / SPK-FIX-005: a discarded proposal, a changed specification and a second generation leave one set of games; the first set never shows as canceled games', async () => {
    const pitch = await field('Regeneration field');
    const divisionId = await division('Regenerated');
    const spec = await specify(divisionId, pitch);
    const first = await generate(spec.id);
    expect(first.status).toBe(201);
    expect(first.body.fixtureIds).toHaveLength(6);

    const draft = await drafts.get(schedulerPrincipal, first.body.scheduleDraftId);
    await drafts.discard(schedulerPrincipal, draft.id, {
      expectedRevision: draft.revision,
      reason: 'The games must start in the afternoon.',
    });
    const edited = await patch(`/fixture-specifications/${spec.id}`, {
      expectedRevision: spec.revision,
      allowedStartTimes: [
        { weekday: 6, time: '14:00' },
        { weekday: 6, time: '16:00' },
      ],
    });
    expect(edited.status).toBe(200);

    // Without the word to replace it, the refusal says what is there and that it can be replaced.
    const refused = await generate(spec.id);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: 'RESOURCE_CONFLICT',
      details: {
        code: 'DIVISION_HAS_FIXTURES',
        divisionId,
        replaceable: true,
        unpublishedCount: 6,
        scheduledCount: 0,
      },
    });
    expect(await live(divisionId)).toHaveLength(6);

    const second = await generate(spec.id, { replaceUnpublished: true });
    expect(second.status).toBe(201);
    expect(second.body.fixtureIds).toHaveLength(6);
    expect(new Set((await live(divisionId)).map((f) => f.id))).toEqual(
      new Set(second.body.fixtureIds),
    );
    expect(timesOf(second.body).every((start) => /T(22|00):00:00/.test(start))).toBe(true);

    const replaced = await t.db
      .selectFrom('fixtures')
      .select(['id', 'status', 'first_scheduled_start'])
      .where('id', 'in', first.body.fixtureIds)
      .execute();
    expect(replaced).toHaveLength(6);
    expect(replaced.every((f) => f.status === 'canceled' && !f.first_scheduled_start)).toBe(true);
    const audits = await t.db
      .selectFrom('audit_records')
      .select(['action', 'reason'])
      .where('target_id', 'in', first.body.fixtureIds)
      .where('reason', 'is not', null)
      .execute();
    expect(audits).toHaveLength(6);

    // Staff see one set in the season's list, and the public page has no canceled games.
    const listed = await get(`/seasons/${season.seasonId}/fixtures?divisionId=${divisionId}`);
    expect(listed.status).toBe(200);
    expect(new Set((listed.body.items as Array<{ id: string }>).map((f) => f.id))).toEqual(
      new Set(second.body.fixtureIds),
    );
    const before = await get(`/competitions/${competitionId}/publication`);
    const published = await post(`/competitions/${competitionId}/publish`, {
      expectedRevision: before.body.revision,
    });
    expect(published.status).toBe(200);
    const seasonCode = published.body.seasons[0].publicCode as string;
    const page = await t.http.get(`/v1/public/${slug}/seasons/${seasonCode}`);
    expect(page.status).toBe(200);
    const shown = (
      page.body.divisions as Array<{ name: string; fixtures: Array<{ status: string }> }>
    ).find((d) => d.name === 'Regenerated');
    expect(shown?.fixtures).toHaveLength(6);
    expect(shown?.fixtures.some((f) => f.status === 'canceled')).toBe(false);
  });

  it('SPK-FIX-002: generating again while the first proposal is still open discards that proposal with its games', async () => {
    const pitch = await field('Open proposal field');
    const divisionId = await division('Open proposal');
    const spec = await specify(divisionId, pitch);
    const first = await generate(spec.id);
    const second = await generate(spec.id, {
      replaceUnpublished: true,
      searchSettings: { ...SEARCH, seed: 9 },
    });
    expect(second.status).toBe(201);
    expect((await drafts.get(schedulerPrincipal, first.body.scheduleDraftId)).status).toBe(
      'discarded',
    );
    expect((await drafts.get(schedulerPrincipal, second.body.scheduleDraftId)).status).toBe(
      'editing',
    );
    expect(await live(divisionId)).toHaveLength(6);
  });

  it('SPK-FIX-002: a run that finds no schedule replaces nothing; the earlier games and their proposal stay', async () => {
    const pitch = await field('Kept field');
    const divisionId = await division('Kept');
    const spec = await specify(divisionId, pitch);
    const first = await generate(spec.id);
    const impossible = await specify(divisionId, pitch, {
      name: 'Too short',
      startsOn: '2027-01-18',
      endsOn: '2027-01-22',
    });
    const second = await generate(impossible.id, { replaceUnpublished: true });
    expect(second.status).toBe(201);
    expect(second.body.outcome).toBe('proven_infeasible');
    expect(new Set((await live(divisionId)).map((f) => f.id))).toEqual(
      new Set(first.body.fixtureIds),
    );
    expect((await drafts.get(schedulerPrincipal, first.body.scheduleDraftId)).status).toBe(
      'editing',
    );
  });

  it('SPK-FIX-005 / §4.12: published games are never replaced, not even before the publication reached the fixtures, and neither is a game added by hand', async () => {
    const pitch = await field('Published field');
    const divisionId = await division('Published');
    const spec = await specify(divisionId, pitch);
    const run = await generate(spec.id);
    const draft = await drafts.get(schedulerPrincipal, run.body.scheduleDraftId);
    await drafts.publish(schedulerPrincipal, draft.id, { expectedRevision: draft.revision });
    // The events exist; the fixtures hear of them through the outbox a moment later.
    const early = await generate(spec.id, { replaceUnpublished: true });
    expect(early.status).toBe(409);
    expect(early.body.details).toMatchObject({ replaceable: false, scheduledCount: 6 });
    await drainOutboxChecked(t);
    const late = await generate(spec.id, { replaceUnpublished: true });
    expect(late.status).toBe(409);
    expect(late.body.details).toMatchObject({ replaceable: false, scheduledCount: 6 });
    expect((await live(divisionId)).every((f) => f.status === 'scheduled')).toBe(true);

    const other = await division('By hand');
    const entries = await t.db
      .selectFrom('team_entries')
      .select('id')
      .where('division_id', '=', other)
      .orderBy('id')
      .execute();
    const manual = await createFixtureFixture(t, {
      seasonId: season.seasonId,
      divisionId: other,
      homeEntryId: entries[0]!.id,
      awayEntryId: entries[1]!.id,
      round: 1,
    });
    const otherSpec = await specify(other, await field('By hand field'));
    const refused = await generate(otherSpec.id, { replaceUnpublished: true });
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ replaceable: false, scheduledCount: 1 });
    expect((await live(other)).map((f) => f.id)).toEqual([manual]);
  });

  it('SPK-FIX-002 / §4.7: two replacing runs at once leave one live set of games', async () => {
    const pitch = await field('Race field');
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const divisionId = await division(`Replace race ${attempt}`);
      const spec = await specify(divisionId, pitch, {
        startsOn: `2027-0${attempt + 2}-01`,
        endsOn: `2027-0${attempt + 2}-28`,
      });
      expect((await generate(spec.id)).status).toBe(201);
      const runs = await Promise.all([
        generate(spec.id, { replaceUnpublished: true }),
        generate(spec.id, { replaceUnpublished: true }),
      ]);
      // Each run that is accepted replaces the one before it; none leaves a second set.
      expect(runs.every((r) => r.status === 201 || r.status === 409)).toBe(true);
      expect(await live(divisionId)).toHaveLength(6);
    }
  });

  it('SPK-FIX-001 / SPK-SCHED-002: a rental on half the field and a closure are left out, with their turnover, and the run says how many start times were taken', async () => {
    const pitch = await field('Rental field');
    const divisionId = await division('Around rentals');
    // A rental on one half blocks the whole field: 09:00 is taken by its 10:00 end plus turnover.
    await createScheduledEvent(t.app.get(EventsService), {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      resourceIds: [pitch.northHalfId],
      start: at('2027-01-16', '10:00'),
      end: at('2027-01-16', '11:00'),
      kind: 'rental',
      sourceType: 'enrollment.booking',
    });
    await createAppliedClosure(t.app.get(ClosuresService), {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      resourceId: pitch.pitchId,
      start: at('2027-01-23', '00:00'),
      end: at('2027-01-24', '00:00'),
    });
    const spec = await specify(divisionId, pitch, { endsOn: '2027-02-06' });
    const run = await generate(spec.id);
    expect(run.status).toBe(201);
    // 09:00 (its turnover runs into the rental) and 11:00 (inside the rental's turnover) of the
    // first Saturday, and the whole closed one.
    expect(run.body.explanation.occupiedStartTimes).toBe(5);
    const times = timesOf(run.body);
    expect(times).not.toContain(new Date(at('2027-01-16', '09:00')).toISOString());
    expect(times).not.toContain(new Date(at('2027-01-16', '11:00')).toISOString());
    expect(times.some((start) => start.startsWith('2027-01-23'))).toBe(false);
  });

  it('SPK-FIX-001 / SPK-AT-011: a field whose every start time is taken gives no proposal and says why; nothing is created', async () => {
    const pitch = await field('Full field');
    const divisionId = await division('No room');
    const events = t.app.get(EventsService);
    for (const day of ['2027-02-06', '2027-02-13']) {
      await createScheduledEvent(events, {
        organizationId: t.organizationId,
        facilityId: t.facilityId,
        resourceIds: [pitch.pitchId],
        start: at(day, '08:00'),
        end: at(day, '15:00'),
        kind: 'rental',
        sourceType: 'enrollment.booking',
      });
    }
    const spec = await specify(divisionId, pitch, { startsOn: '2027-02-06', endsOn: '2027-02-13' });
    const run = await generate(spec.id);
    expect(run.status).toBe(201);
    expect(run.body.outcome).toBe('proven_infeasible');
    expect(run.body.explanation).toMatchObject({ occupiedStartTimes: 6 });
    expect(run.body.explanation.summary).toMatch(/6 start time\(s\) were left out/);
    expect(await live(divisionId)).toEqual([]);
  });

  it('SPK-FIX-001 / SPK-FIX-005: a second division on the same nights and field is placed around the published first one, and its draft publishes without a conflict', async () => {
    const pitch = await field('Shared field');
    const one = await division('Shared one');
    const firstRun = await generate((await specify(one, pitch)).id);
    const firstDraft = await drafts.get(schedulerPrincipal, firstRun.body.scheduleDraftId);
    await drafts.publish(schedulerPrincipal, firstDraft.id, {
      expectedRevision: firstDraft.revision,
    });
    await drainOutboxChecked(t);

    const two = await division('Shared two');
    const secondRun = await generate((await specify(two, pitch)).id);
    expect(secondRun.status).toBe(201);
    expect(secondRun.body.explanation.occupiedStartTimes).toBe(6);
    const taken = new Set(timesOf(firstRun.body));
    expect(timesOf(secondRun.body).filter((start) => taken.has(start))).toEqual([]);
    const secondDraft = await drafts.get(schedulerPrincipal, secondRun.body.scheduleDraftId);
    const publication = await drafts.publish(schedulerPrincipal, secondDraft.id, {
      expectedRevision: secondDraft.revision,
    });
    expect(publication.eventIds).toHaveLength(6);

    // A check of the published division itself does not count its own games as taken.
    const [spec] = await t.db
      .selectFrom('fixture_specifications')
      .select('id')
      .where('division_id', '=', two)
      .execute();
    await drainOutboxChecked(t);
    const check = await generate(spec!.id, { dryRun: true });
    expect(check.body.explanation.occupiedStartTimes).toBe(6);
  });

  it('SPK-FIX-001 / SPK-SCHED-005: a second division is planned around the unpublished draft of the first, the run names that division, and both drafts publish', async () => {
    const pitch = await field('Two drafts field');
    const one = await division('Early planners');
    const firstRun = await generate((await specify(one, pitch)).id);
    expect(firstRun.body.explanation.plannedElsewhere).toBeUndefined();

    const two = await division('Late planners');
    const spec = await specify(two, pitch);
    const secondRun = await generate(spec.id);
    expect(secondRun.status).toBe(201);
    expect(secondRun.body.explanation.occupiedStartTimes).toBe(0);
    expect(secondRun.body.explanation.plannedElsewhere).toEqual([
      {
        divisionId: one,
        divisionName: 'Early planners',
        scheduleDraftId: firstRun.body.scheduleDraftId,
        startTimes: 6,
      },
    ]);
    const wanted = new Set(timesOf(firstRun.body));
    expect(timesOf(secondRun.body)).toHaveLength(6);
    expect(timesOf(secondRun.body).filter((start) => wanted.has(start))).toEqual([]);

    // Whichever is published second is no longer refused.
    for (const id of [secondRun.body.scheduleDraftId, firstRun.body.scheduleDraftId]) {
      const draft = await drafts.get(schedulerPrincipal, id);
      const publication = await drafts.publish(schedulerPrincipal, draft.id, {
        expectedRevision: draft.revision,
      });
      expect(publication.eventIds).toHaveLength(6);
    }
  });

  it('SPK-FIX-001 / SPK-AT-011: no room next to another division’s draft says whose draft it is; a discarded draft frees its times', async () => {
    const pitch = await field('One draft too many');
    const one = await division('Took every start');
    const dates = { startsOn: '2027-02-06', endsOn: '2027-02-13' };
    const firstRun = await generate((await specify(one, pitch, dates)).id);
    expect(timesOf(firstRun.body)).toHaveLength(6);

    const two = await division('Has no start left');
    const spec = await specify(two, pitch, dates);
    const refused = await generate(spec.id);
    expect(refused.status).toBe(201);
    expect(refused.body.outcome).toBe('proven_infeasible');
    expect(refused.body.explanation.summary).toMatch(
      /6 start time\(s\) were left out because the unpublished schedule of Took every start uses the space then/,
    );
    expect(await live(two)).toEqual([]);

    const draft = await drafts.get(schedulerPrincipal, firstRun.body.scheduleDraftId);
    await drafts.discard(schedulerPrincipal, draft.id, {
      expectedRevision: draft.revision,
      reason: 'planned again later',
    });
    const freed = await generate(spec.id);
    expect(freed.body.explanation.plannedElsewhere).toBeUndefined();
    expect(timesOf(freed.body)).toHaveLength(6);
  });

  it('SPK-SCHED-004 / SPK-FIX-001: a plan with less rest than the schedule accepts is generated with the schedule’s own rest, so its draft publishes', async () => {
    const pitch = await field('Double header field');
    const divisionId = await division('Double headers');
    const spec = await specify(divisionId, pitch, {
      minimumRestMinutes: 15,
      startsOn: '2027-03-06',
      endsOn: '2027-03-20',
      allowedStartTimes: ['08:00', '09:30', '11:00', '12:30'].map((time) => ({ weekday: 6, time })),
    });
    const limits = await get(`/facilities/${t.facilityId}/schedule-limits`);
    expect(limits.status).toBe(200);
    expect(limits.body).toEqual({ facilityId: t.facilityId, teamRestMinutes: 60 });

    const run = await generate(spec.id);
    expect(run.status).toBe(201);
    expect(run.body.explanation.teamRest).toEqual({ specified: 15, required: 60, applied: 60 });
    expect(run.body.completenessReport.complete).toBe(true);
    const draft = await drafts.get(schedulerPrincipal, run.body.scheduleDraftId);
    const publication = await drafts.publish(schedulerPrincipal, draft.id, {
      expectedRevision: draft.revision,
    });
    expect(publication.eventIds).toHaveLength(6);

    // A plan that asks for more than the schedule needs keeps its own rest.
    const longer = await generate(
      (await specify(await division('Long rest'), pitch, { minimumRestMinutes: 90 })).id,
      { dryRun: true },
    );
    expect(longer.body.explanation.teamRest).toEqual({ specified: 90, required: 60, applied: 90 });
  });
});
