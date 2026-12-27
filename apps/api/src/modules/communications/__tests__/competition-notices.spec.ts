import { newId, systemPrincipal, type DomainEvent, type Principal } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Outbox, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionEvents,
  CompetitionModule,
  FieldEvents,
  MatchEvents,
  addRosterMemberFixture,
  assignTeamRoleFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import { EventChanged, EventsService, createScheduledEvent, seedResource } from '../../scheduling';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createOrganizationPeople,
  createPersonFixture,
  type OrganizationPeople,
} from '../../identity';
import { CommunicationsModule } from '../communications.module';
import { CodeMailSenderWorker } from '../services/code-mail-sender';
import { CompetitionNotices } from '../services/competition-notices';
import { NotificationsService } from '../services/notifications.service';
import { dispatchOutbox, fakeProviders, recipientsOf } from '../testing/communications-fixtures';
import { withDeclaredPortDoubles } from './support';

/**
 * COM-03 and COM-06 (handlers): team role holders in team audiences (SPK-COMMS-003) and the
 * notices this module composes about competition facts (SPK-COMMS-002 team_invitation,
 * result_published; SPK-CAP-001 availability requests). The competition facts are announced
 * through the outbox exactly as competition emits them.
 */
describe('competition notices and team role holders (COM-03, COM-06)', () => {
  let t: TestApp;
  let org: string;
  let system: Principal;
  let notifications: NotificationsService;
  let people: OrganizationPeople;
  let seasonId: string;

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2026-10-23T12:00:00Z',
    });
    org = t.organizationId;
    system = systemPrincipal(org, 'test');
    notifications = t.app.get(NotificationsService);
    people = await createOrganizationPeople(t, { staffRoles: ['league_manager'] });
    seasonId = (await createSeasonFixture(t, {})).seasonId;
  });
  afterAll(async () => {
    await t.close();
  });

  async function adult(): Promise<string> {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId });
    return personId;
  }

  async function team(name: string) {
    const captain = await adult();
    const entry = await createTeamEntryFixture(t, {
      seasonId,
      captainPersonId: captain,
      teamName: name,
    });
    return { captain, teamEntryId: entry.teamEntryId };
  }

  /** Announces a competition fact through the outbox and dispatches it; returns the event id. */
  async function announce<P extends Record<string, unknown>>(
    definition: { type: string },
    aggregateId: string,
    payload: P,
  ): Promise<string> {
    await t.app.get(UnitOfWork).run(async ({ trx }) => {
      await t.app.get(Outbox).enqueue(trx, definition as never, {
        organizationId: org,
        aggregateType: 'competition',
        aggregateId,
        payload: payload as never,
      });
    });
    const row = await t.db
      .selectFrom('outbox_events')
      .select('id')
      .where('event_type', '=', definition.type)
      .where('aggregate_id', '=', aggregateId)
      .orderBy('id', 'desc')
      .executeTakeFirstOrThrow();
    const summary = await dispatchOutbox(t.app);
    expect(summary.dead).toBe(0);
    return row.id;
  }

  const noticesFrom = (sourceEventId: string) =>
    t.db
      .selectFrom('notifications')
      .selectAll()
      .where('organization_id', '=', org)
      .where('source_event_id', '=', sourceEventId)
      .execute();

  it('SPK-COMMS-003: a co-captain without a roster row receives a team notice', async () => {
    const { captain, teamEntryId } = await team('Falcons');
    const player = await adult();
    const coCaptain = await adult();
    await addRosterMemberFixture(t, { teamEntryId, personId: player });
    await assignTeamRoleFixture(t, { teamEntryId, personId: coCaptain, role: 'co_captain' });

    const notice = await notifications.composeAndQueue(system, {
      kind: 'staff_broadcast',
      category: 'operational',
      audience: { teamEntryIds: [teamEntryId] },
      title: 'Falcons: kit collection',
      body: 'Collect your kit on Saturday.',
    });
    await dispatchOutbox(t.app);
    const recipients = await recipientsOf(t.db, org, notice.id);
    const byPerson = Object.fromEntries(recipients.map((r) => [r.person_id, r]));
    // neither the captain nor the co-captain has a roster row; both hold a team role at the clock
    expect(byPerson[coCaptain]).toMatchObject({
      resolved_basis: 'team_member',
      basis_detail: teamEntryId,
      status: 'authorized',
    });
    expect(byPerson[captain]).toMatchObject({
      resolved_basis: 'team_member',
      status: 'authorized',
    });
    expect(byPerson[player]).toMatchObject({ resolved_basis: 'team_member' });

    // invariant 10: a protected team notice queued while they were co-captain is re-checked at
    // dispatch against the role at the clock
    const protectedNotice = await notifications.composeAndQueue(system, {
      kind: 'result_published',
      audience: { teamEntryIds: [teamEntryId] },
      title: 'Falcons: match notes',
      body: 'Private notes for the team.',
      protected: true,
    });
    await t.db
      .updateTable('team_roles')
      .set({
        effective_to: t.clock.now(),
        ended_by: json({ kind: 'system' }),
        ended_reason: 'stepped down',
      })
      .where('team_entry_id', '=', teamEntryId)
      .where('person_id', '=', coCaptain)
      .execute();
    await dispatchOutbox(t.app);
    const after = await recipientsOf(t.db, org, protectedNotice.id);
    expect(after.find((r) => r.person_id === coCaptain)).toMatchObject({ status: 'revoked' });
    expect(after.find((r) => r.person_id === captain)?.status).toBe('authorized');

    // a later team notice no longer reaches the former co-captain
    const later = await notifications.composeAndQueue(system, {
      kind: 'staff_broadcast',
      category: 'operational',
      audience: { teamEntryIds: [teamEntryId] },
      title: 'Falcons: next week',
      body: 'Training as usual.',
    });
    expect((await recipientsOf(t.db, org, later.id)).map((r) => r.person_id)).not.toContain(
      coCaptain,
    );
  });

  it('SPK-CAP-001: a team invitation to a known person queues one team_invitation notice', async () => {
    const { teamEntryId } = await team('Herons');
    const invitee = await adult();
    const invitationId = newId();
    const eventId = await announce(CompetitionEvents.teamInvitationCreated, invitationId, {
      invitationId,
      teamEntryId,
      recipientPersonId: invitee,
      recipientContactKind: null,
      expiresAt: '2026-10-26T12:00:00.000Z',
    });
    const [notice, ...more] = await noticesFrom(eventId);
    expect(more).toHaveLength(0);
    expect(notice).toMatchObject({
      kind: 'team_invitation',
      category: 'operational',
      protected: true,
      subject_type: 'team_invitation',
      subject_id: invitationId,
      status: 'dispatched',
    });
    expect(notice?.title).toBe('Team invitation: Herons');
    expect((await recipientsOf(t.db, org, notice?.id as string)).map((r) => r.person_id)).toEqual([
      invitee,
    ]);
    const inbox = await t.http.get('/v1/me/inbox').set(await authHeaderForPerson(t, invitee));
    expect(inbox.body.items.map((i: { notificationId: string }) => i.notificationId)).toContain(
      notice?.id,
    );

    // a child invitee: their guardian (receive_messages) is told, never the child directly
    const childInvitation = newId();
    const childEvent = await announce(CompetitionEvents.teamInvitationCreated, childInvitation, {
      invitationId: childInvitation,
      teamEntryId,
      recipientPersonId: people.child.personId,
      recipientContactKind: null,
      expiresAt: '2026-10-26T12:00:00.000Z',
    });
    const [childNotice] = await noticesFrom(childEvent);
    expect(
      (await recipientsOf(t.db, org, childNotice?.id as string)).map((r) => [
        r.person_id,
        r.resolved_basis,
      ]),
    ).toEqual([[people.adult.personId, 'receive_messages']]);
  });

  it('SPK-CAP-001: an invitation to an email address is announced once to whoever proved that address, and to nobody else', async () => {
    const { captain, teamEntryId } = await team('Bitterns');
    const header = await authHeaderForPerson(t, captain);
    const holder = await adult();
    const claimant = await adult();
    await createContactPointFixture(t, {
      personId: holder,
      kind: 'email',
      value: 'proved@example.test',
      verified: true,
    });
    await createContactPointFixture(t, {
      personId: claimant,
      kind: 'email',
      value: 'only.typed@example.test',
      verified: false,
    });
    const invite = async (value: string) => {
      const issued = await t.http
        .post(`/v1/team-entries/${teamEntryId}/invitations`)
        .set(header)
        .set('Idempotency-Key', `k-${newId()}`)
        .send({ recipientContact: { kind: 'email', value } });
      expect(issued.status).toBe(201);
      return issued.body as Record<string, unknown> & { id: string };
    };
    const noticesAbout = (invitationId: string) =>
      t.db
        .selectFrom('notifications')
        .select(['id', 'source_event_id'])
        .where('subject_id', '=', invitationId)
        .execute();

    const proved = await invite('Proved@Example.test');
    const typed = await invite('only.typed@example.test');
    const nobody = await invite('nobody@example.test');
    await dispatchOutbox(t.app);

    const [notice, ...more] = await noticesAbout(proved.id);
    expect(more).toHaveLength(0);
    expect((await recipientsOf(t.db, org, notice?.id as string)).map((r) => r.person_id)).toEqual([
      holder,
    ]);
    expect(await noticesAbout(typed.id)).toHaveLength(0);
    expect(await noticesAbout(nobody.id)).toHaveLength(0);

    // Replaying the event composes nothing.
    const event = await t.db
      .selectFrom('outbox_events')
      .selectAll()
      .where('aggregate_id', '=', proved.id)
      .where('event_type', '=', CompetitionEvents.teamInvitationCreated.type)
      .executeTakeFirstOrThrow();
    await t.app.get(UnitOfWork).run(({ trx }) =>
      t.app.get(CompetitionNotices).onTeamInvitationCreated(trx, {
        id: event.id,
        organizationId: org,
        correlationId: null,
        payload: event.payload,
      } as never),
    );
    expect(await noticesAbout(proved.id)).toHaveLength(1);

    // §4.10: the captain's answers are alike, whoever holds the address.
    const shape = (body: Record<string, unknown>) => ({
      keys: Object.keys(body).sort(),
      emailDelivery: body['emailDelivery'],
    });
    expect(shape(proved)).toEqual(shape(nobody));
    expect(shape(typed)).toEqual(shape(nobody));
  });

  it('SPK-CAP-001, §4.11: a team invitation is emailed without a code, and whoever signs in with that address accepts it', async () => {
    const { captain, teamEntryId } = await team('Avocets');
    const email = fakeProviders(t.app).email;
    await t.app.get(CodeMailSenderWorker).runOnce();
    email.reset();
    const issued = await t.http
      .post(`/v1/team-entries/${teamEntryId}/invitations`)
      .set(await authHeaderForPerson(t, captain))
      .set('Idempotency-Key', `k-${newId()}`)
      .send({ recipientContact: { kind: 'email', value: 'new.player@example.test' } });
    expect(issued.body).toMatchObject({ emailDelivery: 'queued', emailedTo: 'n***@example.test' });
    await t.app.get(CodeMailSenderWorker).runOnce();
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]?.address).toBe('new.player@example.test');
    expect(email.sent[0]?.title).toContain('Avocets');
    expect(email.sent[0]?.body).toContain('sign in with new.player@example.test');
    expect(email.sent[0]?.body).not.toContain(issued.body.token);

    const player = await adult();
    await createContactPointFixture(t, {
      personId: player,
      kind: 'email',
      value: 'new.player@example.test',
      verified: true,
    });
    const accepted = await t.http
      .post(`/v1/team-invitations/${issued.body.id}/accept`)
      .set(await authHeaderForPerson(t, player))
      .set('Idempotency-Key', `k-${newId()}`)
      .send({});
    expect(accepted.status).toBe(200);
  });

  it('SPK-COMMS-002: a published result is one result_published notice to both entries’ team audiences', async () => {
    const home = await team('Owls');
    const away = await team('Ravens');
    const homePlayer = await adult();
    const awayPlayer = await adult();
    await addRosterMemberFixture(t, { teamEntryId: home.teamEntryId, personId: homePlayer });
    await addRosterMemberFixture(t, { teamEntryId: away.teamEntryId, personId: awayPlayer });
    const fixtureId = await createFixtureFixture(t, {
      seasonId,
      homeEntryId: home.teamEntryId,
      awayEntryId: away.teamEntryId,
      status: 'played',
      scheduledStart: new Date('2026-11-10T03:00:00Z'),
      scheduledEnd: new Date('2026-11-10T04:00:00Z'),
    });
    const resultRevisionId = newId();
    const eventId = await announce(MatchEvents.resultPublished, resultRevisionId, {
      resultRevisionId,
      fixtureId,
      seasonId,
      divisionId: null,
      status: 'official',
      classification: 'completed',
      supersededRevisionId: null,
      standingsProjectionId: null,
      reviewExceptionId: null,
      affectedBracketNodeIds: [],
      affectedFixtureIds: [],
      operationId: newId(),
    });
    const notices = await noticesFrom(eventId);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      kind: 'result_published',
      subject_type: 'fixture',
      subject_id: fixtureId,
      title: 'Result published: Owls vs Ravens',
      // The local day: the same teams meet more than once.
      body: 'The official result of Owls vs Ravens on Mon, Nov 9 is published.',
      status: 'dispatched',
    });
    const recipients = (await recipientsOf(t.db, org, notices[0]?.id as string)).map(
      (r) => r.person_id,
    );
    expect(recipients.sort()).toEqual([home.captain, away.captain, homePlayer, awayPlayer].sort());
  });

  it('SPK-CAP-001: an availability request queues one notice per recipient and a guardian with receive_messages gets the child’s', async () => {
    const { teamEntryId } = await team('Swifts');
    const player = await adult();
    const requestId = newId();
    const fixtureId = newId();
    const eventId = await announce(CompetitionEvents.availabilityRequested, requestId, {
      requestId,
      fixtureId,
      teamEntryId,
      recipientPersonIds: [player, people.child.personId],
      scheduledStart: '2026-10-31T17:00:00.000Z',
      facilityId: t.facilityId,
    });
    const notices = await noticesFrom(eventId);
    expect(notices).toHaveLength(1);
    const notice = notices[0];
    expect(notice).toMatchObject({
      kind: 'availability_request',
      category: 'operational',
      protected: true,
      facility_id: t.facilityId,
      subject_type: 'fixture',
      subject_id: fixtureId,
      status: 'dispatched',
    });
    // facility-local time (America/Los_Angeles): 17:00Z is 10:00 AM
    expect(notice?.body).toContain('Sat, Oct 31, 10:00 AM');
    const recipients = await recipientsOf(t.db, org, notice?.id as string);
    expect(recipients.map((r) => [r.person_id, r.resolved_basis]).sort()).toEqual(
      [
        [player, 'self'],
        [people.adult.personId, 'receive_messages'],
      ].sort(),
    );
    // each recipient has the notice in their inbox; the child is never addressed directly
    for (const personId of [player, people.adult.personId]) {
      const inbox = await t.http.get('/v1/me/inbox').set(await authHeaderForPerson(t, personId));
      const item = inbox.body.items.find(
        (i: { notificationId: string }) => i.notificationId === notice?.id,
      );
      expect(item, personId).toBeDefined();
    }
    const guardianItem = (
      await t.http.get('/v1/me/inbox').set(await authHeaderForPerson(t, people.adult.personId))
    ).body.items.find((i: { notificationId: string }) => i.notificationId === notice?.id);
    expect(guardianItem.subjectPersonIds).toEqual([people.child.personId]);
    expect(recipients.map((r) => r.person_id)).not.toContain(people.child.personId);
  });

  it('a replayed availability_requested event queues nothing new', async () => {
    const { teamEntryId } = await team('Kites');
    const player = await adult();
    const requestId = newId();
    const payload = {
      requestId,
      fixtureId: newId(),
      teamEntryId,
      recipientPersonIds: [player],
      scheduledStart: '2026-11-07T17:00:00.000Z',
      facilityId: null,
    };
    const eventId = await announce(CompetitionEvents.availabilityRequested, requestId, payload);
    expect(await noticesFrom(eventId)).toHaveLength(1);
    // the dispatcher redelivers the event
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null })
      .where('id', '=', eventId)
      .execute();
    await dispatchOutbox(t.app);
    // and the handler itself is called again with the same event
    const event: DomainEvent<typeof payload> = {
      id: eventId,
      type: CompetitionEvents.availabilityRequested.type,
      organizationId: org,
      aggregateType: 'competition',
      aggregateId: requestId,
      payload,
      correlationId: null,
      operationId: null,
      occurredAt: t.clock.now().toISOString(),
    } as unknown as DomainEvent<typeof payload>;
    await t.app
      .get(UnitOfWork)
      .run(({ trx }) => t.app.get(CompetitionNotices).onAvailabilityRequested(trx, event as never));
    expect(await noticesFrom(eventId)).toHaveLength(1);
    const all = await t.db
      .selectFrom('notifications')
      .select('id')
      .where('organization_id', '=', org)
      .where('kind', '=', 'availability_request')
      .where('subject_id', '=', payload.fixtureId)
      .execute();
    expect(all).toHaveLength(1);
  });
  it('SPK-FIX-002 / SPK-COMMS-005: a game that waits for a new date is told as postponed, a game called off as canceled', async () => {
    const home = await team('Rainers');
    const away = await team('Suns');
    const newDate = {
      scheduledStart: '2026-11-14T18:00:00.000Z',
      scheduledEnd: '2026-11-14T19:00:00.000Z',
    };
    const newEvent = async () => {
      const { resourceId } = await seedResource(t.db, {
        organizationId: org,
        facilityId: t.facilityId,
      });
      return createScheduledEvent(t.app.get(EventsService), {
        organizationId: org,
        facilityId: t.facilityId,
        resourceIds: [resourceId],
        start: newDate.scheduledStart,
        end: newDate.scheduledEnd,
      });
    };
    const loseTheEvent = async (status: 'postponed' | 'scheduled' | 'canceled') => {
      const schedulingEventId = newId();
      const fixtureId = await createFixtureFixture(t, {
        seasonId,
        homeEntryId: home.teamEntryId,
        awayEntryId: away.teamEntryId,
        status,
        ...(status === 'scheduled' ? { ...newDate, schedulingEventId: (await newEvent()).id } : {}),
      });
      const details = {
        title: 'Rainers v Suns',
        kind: 'game',
        status: 'published',
        facilityId: t.facilityId,
        timezone: 'America/Los_Angeles',
        scheduledStart: '2026-11-07T18:00:00.000Z',
        scheduledEnd: '2026-11-07T19:00:00.000Z',
        resources: [{ id: newId(), name: 'Field 2' }],
      };
      const sourceEventId = await announce(EventChanged, schedulingEventId, {
        eventId: schedulingEventId,
        facilityId: t.facilityId,
        change: 'canceled',
        before: details,
        after: { ...details, status: 'canceled' },
        sourceType: 'fixture',
        sourceId: fixtureId,
        seriesId: null,
        commitments: [home, away].map((side) => ({ partyType: 'team', partyId: side.teamEntryId })),
        publicationId: null,
        closureId: null,
        reason: 'Rain on the field',
        revision: 2,
      });
      const notices = await noticesFrom(sourceEventId);
      expect(notices).toHaveLength(1);
      const recipients = await recipientsOf(t.db, org, notices[0]?.id as string);
      expect(recipients.map((r) => r.person_id).sort()).toEqual(
        [home.captain, away.captain].sort(),
      );
      return notices[0];
    };
    const postponed = {
      kind: 'cancellation',
      title: 'Postponed: Rainers v Suns',
      body: 'Rainers v Suns on Sat, Nov 7, 10:00 AM to 11:00 AM at Field 2 is postponed. You will be told when it has a new date. Reason: Rain on the field',
      // The app reads this, so it does not call the game canceled.
      details_after: expect.objectContaining({
        waitsForDate: true,
        fixtureId: expect.any(String) as string,
      }) as unknown,
    };
    expect(await loseTheEvent('postponed')).toMatchObject(postponed);
    // The game already has its new date when this notice is written, or a closure took its event and
    // the league has not marked the game yet: nobody called the game off.
    expect(await loseTheEvent('scheduled')).toMatchObject(postponed);
    const calledOff = await loseTheEvent('canceled');
    expect(calledOff).toMatchObject({
      kind: 'cancellation',
      title: 'Canceled: Rainers v Suns',
    });
    expect(calledOff?.details_after).not.toHaveProperty('waitsForDate');
  });

  it('SPK-CAP-003: a game that gets another date after a postponement asks its players to answer again', async () => {
    const home = await team('Orcas');
    const away = await team('Seals');
    const { resourceId } = await seedResource(t.db, {
      organizationId: org,
      facilityId: t.facilityId,
      name: 'Field 7',
    });
    const announceDate = async (fixtureId: string, start: string, end: string) => {
      const scheduled = await createScheduledEvent(t.app.get(EventsService), {
        organizationId: org,
        facilityId: t.facilityId,
        resourceIds: [resourceId],
        start,
        end,
        title: 'Orcas v Seals',
        sourceId: fixtureId,
        commitments: [home, away].map((side) => ({
          partyType: 'team' as const,
          partyId: side.teamEntryId,
          role: side === home ? 'home_team' : 'away_team',
        })),
      });
      await dispatchOutbox(t.app);
      const notice = await t.db
        .selectFrom('notifications')
        .select(['title', 'body'])
        .where('organization_id', '=', org)
        .where('subject_id', '=', scheduled.id)
        .executeTakeFirstOrThrow();
      return { notice, eventId: scheduled.id };
    };
    const [first, firstEnd] = ['2026-11-07T18:00:00.000Z', '2026-11-07T19:00:00.000Z'];
    const fixtureId = await createFixtureFixture(t, {
      seasonId,
      homeEntryId: home.teamEntryId,
      awayEntryId: away.teamEntryId,
    });
    const firstDate = await announceDate(fixtureId, first, firstEnd);
    expect(firstDate.notice.body).not.toContain('answer again');
    await t.db
      .updateTable('fixtures')
      .set({
        status: 'scheduled',
        scheduling_event_id: firstDate.eventId,
        scheduled_start: first,
        scheduled_end: firstEnd,
      })
      .where('id', '=', fixtureId)
      .execute();
    await t.db
      .updateTable('fixtures')
      .set({
        status: 'postponed',
        scheduling_event_id: null,
        scheduled_start: null,
        scheduled_end: null,
      })
      .where('id', '=', fixtureId)
      .execute();
    const again = await announceDate(
      fixtureId,
      '2026-11-14T18:00:00.000Z',
      '2026-11-14T19:00:00.000Z',
    );
    expect(again.notice).toMatchObject({
      title: 'Scheduled: Orcas v Seals',
      body: 'Orcas v Seals is scheduled for Sat, Nov 14, 10:00 AM to 11:00 AM at Field 7. Players: please answer again whether you can play.',
    });
  });

  it('SPK-RESULT-001: a result reminder queues one protected notice to the named captains, with the staff note, once', async () => {
    const home = await team('Comets');
    const away = await team('Meteors');
    const reminderId = newId();
    const fixtureId = newId();
    const payload = {
      reminderId,
      fixtureId,
      teamEntryIds: [home.teamEntryId, away.teamEntryId],
      recipientPersonIds: [home.captain, away.captain, home.captain],
      message: 'Score sheet please',
      facilityId: t.facilityId,
    };
    const eventId = await announce(FieldEvents.resultReminderRequested, reminderId, payload);
    const notices = await noticesFrom(eventId);
    expect(notices).toHaveLength(1);
    const notice = notices[0];
    expect(notice).toMatchObject({
      kind: 'result_reminder',
      category: 'operational',
      protected: true,
      subject_type: 'fixture',
      subject_id: fixtureId,
      status: 'dispatched',
    });
    expect(notice?.title).toContain('Comets vs Meteors');
    expect(notice?.body).toContain('Score sheet please');
    const recipients = await recipientsOf(t.db, org, notice?.id as string);
    expect(recipients.map((r) => r.person_id).sort()).toEqual([home.captain, away.captain].sort());
    // a redelivered event composes nothing new
    await t.db
      .updateTable('outbox_events')
      .set({ status: 'pending', dispatched_at: null })
      .where('id', '=', eventId)
      .execute();
    await dispatchOutbox(t.app);
    expect(await noticesFrom(eventId)).toHaveLength(1);
  });
});
