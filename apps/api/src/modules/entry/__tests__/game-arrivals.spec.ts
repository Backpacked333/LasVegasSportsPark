import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { createAcknowledgmentFixture } from '../../catalog';
import {
  addRosterMemberFixture,
  createDivisionFixture,
  createSeasonFixture,
  createSuspensionFixture,
  createTeamEntryFixture,
} from '../../competition';
import { at as instantAt, seedPitchWithHalves } from '../../scheduling';
import {
  adultCustomer,
  drainOutbox,
  entryTestApp,
  post,
  program,
  staffMember,
  TODAY,
  type Actor,
} from './support';

const at = (time: string) => instantAt(TODAY, time);

interface Listed {
  personId: string;
  activities: Array<{
    activity: { type: string; id: string };
    title: string;
    place?: string;
    basis: { kind: string; id: string; status: string };
    checkin: { status: string } | null;
    issues: Array<{ code: string; severity: string; message: string }>;
  }>;
}

/**
 * A game night at the desk (SPK-ENTRY-003, SPK-ENTRY-004, SPK-ENTRY-006, journey A8): a league
 * player who shows a pass or gives a name has a game today, with the forms the season asks for.
 */
describe('league players at the arrival desk (SPK-ENTRY-003, SPK-ENTRY-006)', () => {
  let t: TestApp;
  let desk: Actor;
  let player: Actor;
  let coach: Actor;
  let formId: string;
  let eventId: string;
  let membershipId: string;
  let homeEntryId: string;

  const lookup = async (personId: string): Promise<Listed> => {
    const res = await post(t, '/v1/arrival-lookups', desk, {
      facilityId: t.facilityId,
      holder: { kind: 'person', personId },
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    return (res.body.people as Listed[]).find((p) => p.personId === personId) as Listed;
  };

  beforeAll(async () => {
    t = await entryTestApp();
    desk = await staffMember(t, ['front_desk']);
    const manager = await staffMember(t, ['program_manager']);
    const league = await staffMember(t, ['league_manager']);
    player = await adultCustomer(t);
    coach = await adultCustomer(t);
    const opponent = await adultCustomer(t);
    // The season registers through an offering that requires a form.
    const p = await program(t, manager);
    formId = p.offering.formPolicyVersionId;
    const pitch = await seedPitchWithHalves(t.db, {
      organizationId: t.organizationId,
      facilityId: t.facilityId,
      name: 'Field 2',
    });
    const { seasonId } = await createSeasonFixture(t, {
      status: 'active',
      registrationOfferingRef: p.offering.offeringId,
    });
    const divisionId = await createDivisionFixture(t, { seasonId });
    const home = await createTeamEntryFixture(t, {
      seasonId,
      divisionId,
      captainPersonId: coach.personId,
      teamName: 'Desert Foxes',
    });
    homeEntryId = home.teamEntryId;
    const away = await createTeamEntryFixture(t, {
      seasonId,
      divisionId,
      captainPersonId: opponent.personId,
      teamName: 'Palo Verde',
    });
    membershipId = await addRosterMemberFixture(t, {
      teamEntryId: home.teamEntryId,
      personId: player.personId,
      effectiveFrom: new Date('2027-01-01T00:00:00Z'),
    });
    const game = await post(t, '/v1/fixtures', league, {
      seasonId,
      divisionId,
      homeEntryId: home.teamEntryId,
      awayEntryId: away.teamEntryId,
      schedule: {
        facilityId: t.facilityId,
        resourceIds: [pitch.pitchId],
        scheduledStart: at('19:00'),
        scheduledEnd: at('19:40'),
      },
    });
    expect(game.status, JSON.stringify(game.body)).toBe(201);
    eventId = game.body.fixture.schedulingEventId as string;
    await drainOutbox(t);
  });
  afterAll(async () => {
    await t.close();
  });

  it("SPK-ENTRY-003 / SPK-ENTRY-004: a player's game today is listed with its field, and a form the season asks for keeps them not cleared", async () => {
    const found = await lookup(player.personId);
    expect(found.activities).toHaveLength(1);
    expect(found.activities[0]).toMatchObject({
      activity: { type: 'event', id: eventId },
      title: 'Desert Foxes v Palo Verde',
      place: 'Field 2',
      basis: { kind: 'roster_membership', id: membershipId, status: 'active' },
      checkin: null,
    });
    const blocking = found.activities[0]!.issues.filter((i) => i.severity === 'blocking');
    expect(blocking.map((i) => i.code)).toEqual(['missing_acknowledgment']);
  });

  it('SPK-ENTRY-001 / SPK-ENTRY-006: once the form is signed the player is checked in to the game', async () => {
    await createAcknowledgmentFixture(t, {
      policyVersionId: formId,
      subjectPersonId: player.personId,
      signedByPersonId: player.personId,
    });
    const cleared = await lookup(player.personId);
    expect(cleared.activities[0]!.issues.filter((i) => i.severity === 'blocking')).toEqual([]);
    const checkin = await post(t, '/v1/session-checkins', desk, {
      personId: player.personId,
      activity: { type: 'event', eventId },
    });
    expect(checkin.status, JSON.stringify(checkin.body)).toBe(201);
    expect(checkin.body.status).toBe('admitted');
    expect((await lookup(player.personId)).activities[0]!.checkin).toMatchObject({
      status: 'admitted',
    });
  });

  it('SPK-AT-013 / SPK-DISC-004: a suspended player is not cleared for the game, and the desk does not learn why', async () => {
    const suspended = await adultCustomer(t);
    await addRosterMemberFixture(t, {
      teamEntryId: homeEntryId,
      personId: suspended.personId,
      effectiveFrom: new Date('2027-01-01T00:00:00Z'),
    });
    await createAcknowledgmentFixture(t, {
      policyVersionId: formId,
      subjectPersonId: suspended.personId,
      signedByPersonId: suspended.personId,
    });
    await createSuspensionFixture(t, {
      subjectPersonId: suspended.personId,
      matchCount: 1,
      basis: 'Struck another player',
    });
    const found = await lookup(suspended.personId);
    const blocking = found.activities[0]!.issues.filter((i) => i.severity === 'blocking');
    expect(blocking.map((i) => i.code)).toEqual(['may_not_play']);
    expect(JSON.stringify(found)).not.toMatch(/Struck|suspen/i);
    const checkin = await post(t, '/v1/session-checkins', desk, {
      personId: suspended.personId,
      activity: { type: 'event', eventId },
    });
    expect(checkin.body.status).not.toBe('admitted');
  });

  it('SPK-IAM-007 / SPK-ENTRY-003: a player whose roster row is held under a person merged into them still has their game', async () => {
    const duplicate = await adultCustomer(t);
    const survivor = await adultCustomer(t);
    const rowId = await addRosterMemberFixture(t, {
      teamEntryId: homeEntryId,
      personId: duplicate.personId,
      effectiveFrom: new Date('2027-01-01T00:00:00Z'),
    });
    await createAcknowledgmentFixture(t, {
      policyVersionId: formId,
      subjectPersonId: survivor.personId,
      signedByPersonId: survivor.personId,
    });
    const admin = await staffMember(t, ['system_administrator']);
    const flagged = await post(t, '/v1/duplicate-candidates', admin, {
      personAId: survivor.personId,
      personBId: duplicate.personId,
      reasons: ['same name and birthday'],
      score: 90,
    });
    expect(flagged.status, JSON.stringify(flagged.body)).toBe(201);
    const merged = await post(t, `/v1/duplicate-candidates/${flagged.body.id}/merge`, admin, {
      survivorPersonId: survivor.personId,
      reason: 'Confirmed by phone',
    });
    expect(merged.status, JSON.stringify(merged.body)).toBe(201);
    await drainOutbox(t);

    const found = await lookup(survivor.personId);
    expect(found.activities).toMatchObject([
      { activity: { type: 'event', id: eventId }, basis: { kind: 'roster_membership', id: rowId } },
    ]);
    expect(found.activities[0]!.issues.filter((i) => i.severity === 'blocking')).toEqual([]);
    const checkin = await post(t, '/v1/session-checkins', desk, {
      personId: survivor.personId,
      activity: { type: 'event', eventId },
    });
    expect(checkin.body).toMatchObject({ status: 'admitted' });
  });

  it('SPK-ENTRY-006: a coach or captain who is not on the roster has no game to be checked in to', async () => {
    expect((await lookup(coach.personId)).activities).toEqual([]);
  });
});
