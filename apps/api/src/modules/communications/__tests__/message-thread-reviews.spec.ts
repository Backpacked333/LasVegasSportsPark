import { newId } from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionModule,
  addRosterMemberFixture,
  createDivisionFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  authHeaderForPerson,
  createAccountFixture,
  createOrganizationPeople,
  createPersonFixture,
  createStaffMemberFixture,
} from '../../identity';
import { SchedulingModule } from '../../scheduling';
import { CommunicationsModule } from '../communications.module';
import { withDeclaredPortDoubles } from './support';

const key = () => `k-${newId()}`;
type Auth = { Authorization: string };

/**
 * SPK-COMMS-010 (proposed amendment PA-12; DEC-109) with §2.1, §4.3 and §4.14: the safeguarding
 * review of a team's conversations is authorized at the facility of the team's division. The role
 * alone is not enough: a general manager of one facility does not read another facility's
 * families and coaches.
 */
describe('safeguarding review of message threads and facility scope (SPK-COMMS-010, §4.3)', () => {
  let t: TestApp;
  let northId: string;
  let southId: string;
  let wholeOrganization: Auth;
  let northManager: Auth;
  let northManagerPersonId: string;
  let southManager: Auth;
  let northTeam: string;
  let southTeam: string;
  let teamOfDivisionWithoutFacility: string;
  let teamWithoutDivision: string;
  let northThreadId: string;
  let southThreadId: string;

  const review = (auth: Auth, contextId: string) =>
    t.http.post('/v1/message-thread-reviews').set(auth).set('Idempotency-Key', key()).send({
      contextType: 'team_entry',
      contextId,
      reason: 'A parent raised a concern about this conversation.',
    });
  const reviewAudits = (actorPersonId: string) =>
    t.db
      .selectFrom('audit_records')
      .select(['target_id', 'target_type'])
      .where('action', '=', 'communications.review_message_threads')
      .where(sql<boolean>`actor->>'personId' = ${actorPersonId}`)
      .execute();

  /** A team with a coach, a child on its roster and one message from the child's parent. */
  async function teamWithConversation(
    seasonId: string,
    divisionId: string | null,
    teamName: string,
    text: string,
  ): Promise<{ teamEntryId: string; threadId: string }> {
    const coachId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: coachId });
    const entry = await createTeamEntryFixture(t, {
      seasonId,
      divisionId,
      captainPersonId: coachId,
      teamName,
    });
    const family = await createOrganizationPeople(t, {});
    await addRosterMemberFixture(t, {
      teamEntryId: entry.teamEntryId,
      personId: family.child.personId,
    });
    const parent = await authHeaderForPerson(t, family.adult.personId);
    const opened = await t.http
      .post('/v1/message-threads')
      .set(parent)
      .set('Idempotency-Key', key())
      .send({
        kind: 'direct',
        contextType: 'team_entry',
        contextId: entry.teamEntryId,
        subjectPersonId: family.child.personId,
      });
    expect(opened.status, JSON.stringify(opened.body)).toBe(200);
    const sent = await t.http
      .post(`/v1/message-threads/${opened.body.id as string}/messages`)
      .set(parent)
      .set('Idempotency-Key', key())
      .send({ body: text });
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    return { teamEntryId: entry.teamEntryId, threadId: opened.body.id as string };
  }

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, SchedulingModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2026-11-20T16:00:00Z',
      capabilities: ['coach_messaging'],
    });
    northId = t.facilityId;
    southId = newId();
    await t.db
      .insertInto('facilities')
      .values({
        id: southId,
        organization_id: t.organizationId,
        slug: 'south',
        name: 'South complex',
        timezone: 'America/Los_Angeles',
        address: null,
      })
      .execute();
    const manager = async (facilityIds?: string[]) => {
      const staff = await createStaffMemberFixture(t, { roles: ['general_manager'], facilityIds });
      return { personId: staff.personId, auth: await authHeaderForPerson(t, staff.personId) };
    };
    wholeOrganization = (await manager()).auth;
    const north = await manager([northId]);
    northManager = north.auth;
    northManagerPersonId = north.personId;
    // The same person also works the front desk everywhere: that role holds no review, so it
    // never widens where the general manager role applies (identity-05).
    await createStaffMemberFixture(t, { personId: north.personId, roles: ['front_desk'] });
    northManager = await authHeaderForPerson(t, north.personId);
    southManager = (await manager([southId])).auth;

    const season = await createSeasonFixture(t, {});
    const northDivision = await createDivisionFixture(t, {
      seasonId: season.seasonId,
      name: 'North U9',
      facilityId: northId,
    });
    const southDivision = await createDivisionFixture(t, {
      seasonId: season.seasonId,
      name: 'South U9',
      facilityId: southId,
    });
    const noFacilityDivision = await createDivisionFixture(t, {
      seasonId: season.seasonId,
      name: 'Travel U9',
      facilityId: null,
    });
    const northern = await teamWithConversation(
      season.seasonId,
      northDivision,
      'North Foxes U9',
      'North: can Maya come late on Saturday?',
    );
    northTeam = northern.teamEntryId;
    northThreadId = northern.threadId;
    const southern = await teamWithConversation(
      season.seasonId,
      southDivision,
      'South Lions U9',
      'South: Leo has a doctor appointment.',
    );
    southTeam = southern.teamEntryId;
    southThreadId = southern.threadId;
    teamOfDivisionWithoutFacility = (
      await teamWithConversation(
        season.seasonId,
        noFacilityDivision,
        'Travel Hawks U9',
        'Travel: who drives to the tournament?',
      )
    ).teamEntryId;
    teamWithoutDivision = (
      await teamWithConversation(
        season.seasonId,
        null,
        'Unplaced Owls U9',
        'Unplaced: when do we hear about the division?',
      )
    ).teamEntryId;
  });
  afterAll(async () => {
    await t?.close();
  });

  it('SPK-COMMS-010, §4.3: a general manager whose role is scoped to facility A reviews a team of facility A and gets NOT_FOUND for a team of facility B, with nothing read or audited', async () => {
    const own = await review(northManager, northTeam);
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(own.body.threads.map((th: { id: string }) => th.id)).toEqual([northThreadId]);
    expect(JSON.stringify(own.body)).toContain('North: can Maya come late on Saturday?');

    const other = await review(northManager, southTeam);
    expect(other.status, JSON.stringify(other.body)).toBe(404);
    expect(other.body.code).toBe('NOT_FOUND');
    expect(JSON.stringify(other.body)).not.toContain('South');
    // Only the allowed review left a record: one per thread read.
    expect(await reviewAudits(northManagerPersonId)).toEqual([
      { target_id: northThreadId, target_type: 'message_thread' },
    ]);

    // The mirror image: the South manager reads South and not North.
    const south = await review(southManager, southTeam);
    expect(south.status, JSON.stringify(south.body)).toBe(200);
    expect(south.body.threads.map((th: { id: string }) => th.id)).toEqual([southThreadId]);
    expect((await review(southManager, northTeam)).status).toBe(404);

    // A reviewer whose role covers the whole organization reads both.
    for (const [team, thread] of [
      [northTeam, northThreadId],
      [southTeam, southThreadId],
    ] as const) {
      const all = await review(wholeOrganization, team);
      expect(all.status, JSON.stringify(all.body)).toBe(200);
      expect(all.body.threads.map((th: { id: string }) => th.id)).toEqual([thread]);
    }
  });

  it('SPK-COMMS-010, §4.3, §4.10: a team without a facility of record, and an id that names no team, are reviewed by an organization-wide reviewer only; a scoped reviewer gets the same NOT_FOUND as for another facility', async () => {
    const elsewhere = await review(northManager, southTeam);
    const unknownTeam = newId();
    for (const contextId of [teamOfDivisionWithoutFacility, teamWithoutDivision, unknownTeam]) {
      const refused = await review(northManager, contextId);
      expect(refused.status, JSON.stringify(refused.body)).toBe(404);
      // Nothing in the answer tells a team that exists from one that does not.
      expect({ code: refused.body.code, message: refused.body.message }).toEqual({
        code: elsewhere.body.code,
        message: elsewhere.body.message,
      });
    }
    expect(
      (await reviewAudits(northManagerPersonId)).filter((a) => a.target_id !== northThreadId),
    ).toEqual([]);

    for (const contextId of [teamOfDivisionWithoutFacility, teamWithoutDivision]) {
      const allowed = await review(wholeOrganization, contextId);
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(allowed.body.threads).toHaveLength(1);
    }
    // An id that names no team: an empty review, still audited (as before).
    const nothing = await review(wholeOrganization, unknownTeam);
    expect(nothing.status, JSON.stringify(nothing.body)).toBe(200);
    expect(nothing.body.threads).toEqual([]);
    const audited = await t.db
      .selectFrom('audit_records')
      .select('target_type')
      .where('action', '=', 'communications.review_message_threads')
      .where('target_id', '=', unknownTeam)
      .execute();
    expect(audited).toEqual([{ target_type: 'team_entry' }]);
  });

  it('SPK-COMMS-010: a member of staff without the review role is refused outright, whatever the facility', async () => {
    const desk = await createStaffMemberFixture(t, {
      roles: ['front_desk'],
      facilityIds: [northId],
    });
    const auth = await authHeaderForPerson(t, desk.personId);
    for (const contextId of [northTeam, southTeam, newId()]) {
      const denied = await review(auth, contextId);
      expect(denied.status).toBe(403);
      expect(denied.body.code).toBe('ACCESS_DENIED');
    }
  });
});
