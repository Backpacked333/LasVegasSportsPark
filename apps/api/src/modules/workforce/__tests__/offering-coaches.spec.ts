import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createOfferingFixture, createOfferingSessionFixture } from '../../catalog';
import {
  addRosterMemberFixture,
  assignTeamRoleFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import { createPersonFixture, createRelationshipFixture } from '../../identity';
import { at } from '../../scheduling';
import { createAssignmentFixture } from '../testing/workforce-fixtures';
import { adultCustomer, staffMember, workforceTestApp, type Actor } from './support';

/**
 * `GET /v1/offerings/{id}/coaches` (parent-app redesign M 3d "Coach Ana Ruiz · Coaches Maya's
 * team"; SPK-STAFF-002, §4.10, §4.14): a customer reads the coaches of a published activity by
 * name only, and whether one of them leads a team their own child plays on.
 */
describe('the coaches of an activity for a customer (M 3d; SPK-STAFF-002, §4.10, §4.14)', () => {
  let t: TestApp;
  let parent: Actor;
  let stranger: Actor;
  let programManager: Actor;
  let child: string;
  let ana: Actor;
  let published: string;
  let draft: string;
  const sessions: string[] = [];

  const get = (path: string, actor: Actor) => t.http.get(`/v1${path}`).set(actor.header);
  const start = (day: string) => new Date(at(day, '16:00'));
  const end = (day: string) => new Date(at(day, '17:00'));

  async function coachOn(
    offeringId: string,
    sessionId: string,
    day: string,
    personId: string,
    over: Partial<Parameters<typeof createAssignmentFixture>[1]> = {},
  ) {
    return createAssignmentFixture(t, {
      targetType: 'session',
      targetId: sessionId,
      offeringId,
      personId,
      kind: 'coach',
      role: 'instructor',
      status: 'accepted',
      scheduledStart: start(day),
      scheduledEnd: end(day),
      ...over,
    });
  }

  beforeAll(async () => {
    t = await workforceTestApp();
    programManager = await staffMember(t, ['program_manager']);
    parent = await adultCustomer(t);
    stranger = await adultCustomer(t);
    child = await createPersonFixture(t, { kind: 'child', givenName: 'Maya' });
    await createRelationshipFixture(t, {
      actorPersonId: parent.personId,
      subjectPersonId: child,
      permissions: ['view', 'register'],
    });
    ana = await adultCustomer(t, { givenName: 'Ana' });
    const responsibleManagerPersonId = programManager.personId;
    published = (
      await createOfferingFixture(t, {
        responsibleManagerPersonId,
        publicationState: 'registration_open',
      })
    ).offeringId;
    draft = (
      await createOfferingFixture(t, { responsibleManagerPersonId, publicationState: 'draft' })
    ).offeringId;
    for (const day of ['2027-03-06', '2027-03-13', '2027-03-20']) {
      sessions.push(
        await createOfferingSessionFixture(t, {
          offeringId: published,
          scheduledStart: start(day),
          scheduledEnd: end(day),
          status: day === '2027-03-20' ? 'canceled' : 'scheduled',
        }),
      );
    }
  });
  afterAll(async () => {
    await t.close();
  });

  it('SPK-STAFF-002: nobody is named until a coach has accepted; proposed and offered assignments never count', async () => {
    const hopeful = await adultCustomer(t, { givenName: 'Offered' });
    await coachOn(published, sessions[0]!, '2027-03-06', hopeful.personId, { status: 'offered' });
    const other = await adultCustomer(t, { givenName: 'Proposed' });
    await coachOn(published, sessions[1]!, '2027-03-13', other.personId, {
      status: 'proposed',
      slot: 2,
    });
    const res = await get(`/offerings/${published}/coaches`, parent);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toEqual({ offeringId: published, coaches: [] });
  });

  it('§4.14: an accepted coach is named with the sessions they take, and nothing else about them', async () => {
    await coachOn(published, sessions[0]!, '2027-03-06', ana.personId, { slot: 3 });
    await coachOn(published, sessions[1]!, '2027-03-13', ana.personId, { slot: 3 });
    // A cancelled session's coach and a referee on a session are not "the coach".
    const onCancelled = await adultCustomer(t, { givenName: 'Cancelled' });
    await coachOn(published, sessions[2]!, '2027-03-20', onCancelled.personId, { slot: 3 });
    const official = await adultCustomer(t, { givenName: 'Referee' });
    await coachOn(published, sessions[0]!, '2027-03-06', official.personId, {
      kind: 'official',
      role: 'referee',
      slot: 4,
    });
    const res = await get(`/offerings/${published}/coaches`, parent);
    expect(res.status).toBe(200);
    expect(res.body.coaches).toHaveLength(1);
    const [coach] = res.body.coaches;
    expect(coach.displayName).toMatch(/^Ana /);
    expect(coach).toEqual({ displayName: coach.displayName, sessionCount: 2, coachesTeamsOf: [] });
    // Name and counts only: no person, account, contact or assignment identifier.
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(ana.personId);
    expect(text).not.toContain(ana.accountId);
    expect(Object.keys(coach).sort()).toEqual(['coachesTeamsOf', 'displayName', 'sessionCount']);
  });

  it('M 3d: "coaches Maya\'s team" only when the coach leads a team the reader’s own child plays on', async () => {
    const season = await createSeasonFixture(t, { status: 'active' });
    const entry = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: ana.personId,
      teamName: 'Desert Foxes U9',
    });
    await addRosterMemberFixture(t, { teamEntryId: entry.teamEntryId, personId: child });
    const mine = await get(`/offerings/${published}/coaches`, parent);
    expect(mine.body.coaches[0].coachesTeamsOf).toEqual([
      { personId: child, teamName: 'Desert Foxes U9' },
    ]);
    // Another family reads the same coach without learning whose team it is.
    const theirs = await get(`/offerings/${published}/coaches`, stranger);
    expect(theirs.status).toBe(200);
    expect(theirs.body.coaches[0].coachesTeamsOf).toEqual([]);
    expect(JSON.stringify(theirs.body)).not.toContain(child);

    // A team the child plays on that someone else leads says nothing about Ana.
    const otherCaptain = await adultCustomer(t);
    const second = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: otherCaptain.personId,
      teamName: 'Comets U9',
    });
    await addRosterMemberFixture(t, { teamEntryId: second.teamEntryId, personId: child });
    const again = await get(`/offerings/${published}/coaches`, parent);
    expect(again.body.coaches[0].coachesTeamsOf).toEqual([
      { personId: child, teamName: 'Desert Foxes U9' },
    ]);
    // A co-captain leads too.
    await assignTeamRoleFixture(t, {
      teamEntryId: second.teamEntryId,
      personId: ana.personId,
      role: 'co_captain',
    });
    const both = await get(`/offerings/${published}/coaches`, parent);
    expect(
      both.body.coaches[0].coachesTeamsOf.map((c: { teamName: string }) => c.teamName).sort(),
    ).toEqual(['Comets U9', 'Desert Foxes U9']);
  });

  it('§4.10: an offering that is not published is not found for a customer and names nobody for staff; signed out is refused', async () => {
    const session = await createOfferingSessionFixture(t, {
      offeringId: draft,
      scheduledStart: start('2027-03-27'),
      scheduledEnd: end('2027-03-27'),
    });
    await coachOn(draft, session, '2027-03-27', ana.personId, { slot: 5 });
    const hidden = await get(`/offerings/${draft}/coaches`, parent);
    expect(hidden.status).toBe(404);
    expect(hidden.body.code).toBe('NOT_FOUND');
    const staff = await get(`/offerings/${draft}/coaches`, programManager);
    expect(staff.status).toBe(200);
    expect(staff.body).toEqual({ offeringId: draft, coaches: [] });
    expect((await t.http.get(`/v1/offerings/${published}/coaches`)).status).toBe(401);
  });
});
