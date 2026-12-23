import { newId, type EventPayload } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Outbox, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionModule,
  FieldEvents,
  MatchEvents,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { dispatchOutbox, recipientsOf } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

type Reminder = EventPayload<typeof FieldEvents.resultReminderRequested>;
type Incident = EventPayload<typeof MatchEvents.incidentReported>;

/**
 * Notices worded for the person who reads them: a missing result is asked of the official who can
 * submit it and the score of the captain who cannot (SPK-RESULT-001); an injury report says "you"
 * or "your child", and the day it happened (SPK-DISC-005, SPK-COMMS-002).
 */
describe('result reminders and injury reports (SPK-RESULT-001, SPK-DISC-005, SPK-COMMS-002)', () => {
  let t: TestApp;
  let org: string;
  let captain: string;
  let referee: string;
  let fixtureId: string;
  let teamEntryIds: string[];

  async function adult(givenName = 'Jordan'): Promise<string> {
    const personId = await createPersonFixture(t, {
      kind: 'adult',
      givenName,
      familyName: 'Reed',
    });
    await createAccountFixture(t, { personId });
    return personId;
  }

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2026-11-08T17:00:00Z',
    });
    org = t.organizationId;
    captain = await adult('Casey');
    referee = await adult('Robin');
    const { seasonId } = await createSeasonFixture(t, {});
    const entries = [];
    for (const teamName of ['Comets', 'Meteors']) {
      entries.push(
        await createTeamEntryFixture(t, { seasonId, captainPersonId: captain, teamName }),
      );
    }
    teamEntryIds = entries.map((entry) => entry.teamEntryId);
    fixtureId = await createFixtureFixture(t, {
      seasonId,
      homeEntryId: teamEntryIds[0] as string,
      awayEntryId: teamEntryIds[1] as string,
    });
  });
  afterAll(async () => {
    await t.close();
  });

  async function announce(
    definition: typeof FieldEvents.resultReminderRequested | typeof MatchEvents.incidentReported,
    aggregateId: string,
    payload: Reminder | Incident,
  ): Promise<void> {
    await t.app.get(UnitOfWork).run(async ({ trx }) => {
      await t.app.get(Outbox).enqueue(trx, definition as never, {
        organizationId: org,
        aggregateType: 'competition',
        aggregateId,
        payload: payload as never,
      });
    });
    expect((await dispatchOutbox(t.app)).dead).toBe(0);
  }

  async function noticesAbout(subjectId: string, reminderId?: string) {
    const rows = await t.db
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', org)
      .where('subject_id', '=', subjectId)
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const mine = reminderId
      ? rows.filter((r) => (r.details_after as { reminderId?: string })?.reminderId === reminderId)
      : rows;
    return Promise.all(
      mine.map(async (row) => ({
        title: row.title,
        body: row.body,
        protected: row.protected,
        to: (await recipientsOf(t.db, org, row.id)).map((r) => r.person_id).sort(),
      })),
    );
  }

  const reminder = (overrides: Partial<Reminder>): Reminder => ({
    reminderId: newId(),
    fixtureId,
    teamEntryIds,
    recipientPersonIds: [captain],
    officialPersonIds: [referee],
    message: null,
    facilityId: t.facilityId,
    ...overrides,
  });
  async function remind(overrides: Partial<Reminder>) {
    const payload = reminder(overrides);
    await announce(FieldEvents.resultReminderRequested, payload.reminderId, payload);
    return noticesAbout(fixtureId, payload.reminderId);
  }

  it('SPK-RESULT-001: the official is asked to submit the result, the captain to send the score', async () => {
    const notices = await remind({ message: 'Score sheet please' });
    expect(notices).toHaveLength(2);
    expect(notices.find((n) => n.to.includes(referee))).toEqual({
      title: 'Result needed: Comets vs Meteors',
      body: 'Please submit the result of Comets vs Meteors in your workspace. Note from league staff: Score sheet please',
      protected: true,
      to: [referee],
    });
    const toCaptain = notices.find((n) => n.to.includes(captain));
    expect(toCaptain).toEqual({
      title: 'Result needed: Comets vs Meteors',
      body: 'We have no result for Comets vs Meteors yet. Please send the score to the league office. Note from league staff: Score sheet please',
      protected: true,
      to: [captain],
    });
    expect(toCaptain?.body).not.toMatch(/submit/i);
  });

  it('SPK-RESULT-001: without an official only the captains are asked, and an earlier event without the field still works', async () => {
    expect((await remind({ officialPersonIds: [] })).map((n) => n.to)).toEqual([[captain]]);
    expect((await remind({ officialPersonIds: undefined })).map((n) => n.to)).toEqual([[captain]]);
  });

  it('SPK-RESULT-001: an official who captains a side is asked once, to submit; an official alone is asked too', async () => {
    const both = await remind({ officialPersonIds: [captain] });
    expect(both).toHaveLength(1);
    expect(both[0]?.body).toContain('Please submit the result');
    const alone = await remind({ recipientPersonIds: [] });
    expect(alone.map((n) => n.to)).toEqual([[referee]]);
  });

  it('§4.11: a redelivered reminder asks nobody twice', async () => {
    const payload = reminder({});
    await announce(FieldEvents.resultReminderRequested, payload.reminderId, payload);
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null })
      .where('aggregate_id', '=', payload.reminderId)
      .execute();
    expect((await dispatchOutbox(t.app)).dead).toBe(0);
    expect(await noticesAbout(fixtureId, payload.reminderId)).toHaveLength(2);
  });

  const incident = async (subjectPersonId: string, overrides: Partial<Incident> = {}) => {
    const payload: Incident = {
      incidentId: newId(),
      kind: 'injury',
      severity: 'low',
      fixtureId: null,
      subjectPersonId,
      sessionId: null,
      facilityId: t.facilityId,
      // Reported the day after: 6:30 PM on Saturday at the facility is Sunday in UTC.
      occurredAt: '2026-11-08T02:30:00.000Z',
      ...overrides,
    };
    await announce(MatchEvents.incidentReported, payload.incidentId, payload);
    return noticesAbout(payload.incidentId);
  };

  it('SPK-DISC-005, SPK-SCHED-008: a child’s guardian reads "your child" and the day it happened at the facility', async () => {
    const guardian = await adult('Morgan');
    const child = await createPersonFixture(t, {
      kind: 'child',
      givenName: 'Ava',
      dateOfBirth: '2015-05-05',
    });
    await createRelationshipFixture(t, {
      actorPersonId: guardian,
      subjectPersonId: child,
      permissions: ['view', 'receive_messages'],
    });
    const [notice, ...rest] = await incident(child);
    expect(rest).toEqual([]);
    expect(notice).toMatchObject({
      title: 'Injury report from Sat, Nov 7',
      protected: true,
      to: [guardian],
    });
    expect(notice?.body).toMatch(
      /^An injury to your child was recorded at .+ on Sat, Nov 7, with what was done about it\. Call the front desk/,
    );
    expect(notice?.body).not.toContain('Ava');
  });

  it('SPK-DISC-005: an injured adult reads "you", and whoever also hears for them reads the name', async () => {
    const injured = await adult('Jordan');
    const [own] = await incident(injured);
    expect(own?.to).toEqual([injured]);
    expect(own?.body).toContain('An injury to you was recorded');
    expect(own?.body).not.toContain('child');
    // Without a facility the only clock there is, the organization's one zone, still gives the day.
    const [away] = await incident(injured, { facilityId: null });
    expect(away?.title).toBe('Injury report from Sat, Nov 7');
  });
});
