import { newId } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import {
  CompetitionModule,
  addRosterMemberFixture,
  assignTeamRoleFixture,
  createFixtureFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../competition';
import {
  authHeaderForPerson,
  createAccountFixture,
  createContactPointFixture,
  createOrganizationPeople,
  createPersonFixture,
  createRelationshipFixture,
  type OrganizationPeople,
} from '../../identity';
import { SchedulingModule } from '../../scheduling';
import { CommunicationsModule } from '../communications.module';
import { dispatchOutbox } from '../testing/communications-fixtures';
import { DEFAULT_MESSAGING_POLICY } from '../threads/messaging.policy';
import { withDeclaredPortDoubles } from './support';

const key = () => `k-${newId()}`;
type Auth = { Authorization: string };

/**
 * SPK-COMMS-010 (proposed amendment PA-12, capability `coach_messaging`, DEC-108 pending; handoff
 * M 4d "Message the coach", M 1i "Team chat", staff "Coach · Team messages"): a family and the
 * coach of its team write through the park. Who is on which side comes from current authority
 * (guardian grants, the team's roster and its captain and co-captains), never from the request.
 */
describe('messages between a family and a coach (SPK-COMMS-010, PA-12, M 4d, M 1i)', () => {
  let t: TestApp;
  let org: string;
  let people: OrganizationPeople;
  let parent: Auth;
  let coach: Auth;
  let coachId: string;
  let assistant: Auth;
  let assistantId: string;
  let stranger: Auth;
  let otherParent: Auth;
  let otherParentId: string;
  let otherChildId: string;
  let manager: Auth;
  let frontDesk: Auth;
  let teamEntryId: string;
  let otherTeamEntryId: string;
  let fixtureId: string;
  let directId: string;

  const adult = async (): Promise<{ id: string; auth: Auth }> => {
    const id = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: id });
    return { id, auth: await authHeaderForPerson(t, id) };
  };
  const post = (auth: Auth, threadId: string, body: Record<string, unknown>) =>
    t.http
      .post(`/v1/message-threads/${threadId}/messages`)
      .set(auth)
      .set('Idempotency-Key', key())
      .send(body);
  /** The person's in-app notices about threads (what the inbox and its badge show). */
  const noticesOf = (personId: string) =>
    t.db
      .selectFrom('delivery_attempts as a')
      .innerJoin('notification_recipients as r', 'r.id', 'a.recipient_id')
      .innerJoin('notifications as n', 'n.id', 'a.notification_id')
      .select(['a.id', 'a.status', 'n.subject_id'])
      .where('a.organization_id', '=', org)
      .where('a.channel', '=', 'in_app')
      .where('r.person_id', '=', personId)
      .where('n.kind', '=', 'thread_message')
      .execute();
  const open = (auth: Auth, body: Record<string, unknown>) =>
    t.http.post('/v1/message-threads').set(auth).set('Idempotency-Key', key()).send(body);

  beforeAll(async () => {
    t = await createTestApp({
      configure: withDeclaredPortDoubles,
      imports: [CommunicationsModule, SchedulingModule, CompetitionModule],
      principalResolver: 'module',
      clockStart: '2026-11-20T16:00:00Z',
    });
    org = t.organizationId;
    people = await createOrganizationPeople(t, { staffRoles: ['general_manager'] });
    parent = await authHeaderForPerson(t, people.adult.personId);
    manager = await authHeaderForPerson(t, people.staff.personId);
    const desk = await createOrganizationPeople(t, { staffRoles: ['front_desk'] });
    frontDesk = await authHeaderForPerson(t, desk.staff.personId);
    // The other side's contact details exist, and must never appear in any answer.
    await createContactPointFixture(t, {
      personId: people.adult.personId,
      kind: 'email',
      value: 'dana.private@example.test',
    });

    const c = await adult();
    coach = c.auth;
    coachId = c.id;
    await createContactPointFixture(t, {
      personId: coachId,
      kind: 'phone',
      value: '+17025550142',
    });
    const a = await adult();
    assistant = a.auth;
    assistantId = a.id;
    stranger = (await adult()).auth;
    const o = await adult();
    otherParent = o.auth;
    otherParentId = o.id;
    otherChildId = await createPersonFixture(t, { kind: 'child' });
    await createRelationshipFixture(t, {
      actorPersonId: otherParentId,
      subjectPersonId: otherChildId,
      permissions: ['view', 'receive_messages'],
    });

    const season = await createSeasonFixture(t, {});
    const entry = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: coachId,
      teamName: 'Desert Foxes U9',
    });
    teamEntryId = entry.teamEntryId;
    await assignTeamRoleFixture(t, { teamEntryId, personId: assistantId, role: 'co_captain' });
    await addRosterMemberFixture(t, { teamEntryId, personId: people.child.personId });
    await addRosterMemberFixture(t, { teamEntryId, personId: otherChildId });
    const otherCoach = await adult();
    const other = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: otherCoach.id,
      teamName: 'Lions U9',
    });
    otherTeamEntryId = other.teamEntryId;
    fixtureId = await createFixtureFixture(t, {
      seasonId: season.seasonId,
      homeEntryId: teamEntryId,
      awayEntryId: otherTeamEntryId,
      // As on M 4d: the thread is about a game that was canceled.
      status: 'canceled',
      scheduledStart: '2026-11-21T17:00:00Z',
      scheduledEnd: '2026-11-21T17:50:00Z',
    });
  });
  afterAll(async () => {
    await t.close();
  });

  describe('with the capability off (ADR-002: nothing changes for an operator who has not accepted it)', () => {
    it('reads answer, saying the coach cannot be written to; opening a thread is refused CAPABILITY_DISABLED', async () => {
      const contexts = await t.http
        .get('/v1/message-contexts')
        .query({ fixtureId })
        .set(parent)
        .expect(200);
      expect(contexts.body.items).toHaveLength(1);
      expect(contexts.body.items[0]).toMatchObject({
        contextId: teamEntryId,
        contextName: 'Desert Foxes U9',
        canMessageCoach: false,
        directThreadId: null,
      });
      const refused = await open(parent, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: people.child.personId,
      }).expect(403);
      expect(refused.body.details.code).toBe('CAPABILITY_DISABLED');
      expect(refused.body.details.capability).toBe('coach_messaging');
      const mine = await t.http.get('/v1/me/message-threads').set(parent).expect(200);
      expect(mine.body).toEqual({ items: [], unreadTotal: 0 });
      // Someone with no participant on the team learns nothing, capability or not.
      const hidden = await open(stranger, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: people.child.personId,
      }).expect(404);
      expect(hidden.body.code).toBe('NOT_FOUND');
    });
  });

  describe('with the capability on', () => {
    beforeAll(async () => {
      await t.enableCapability('coach_messaging');
    });

    it('SPK-COMMS-010: the coach is derived from the team, not the request: the contexts of a game name the team, the participant and its captain and co-captain', async () => {
      const res = await t.http.get('/v1/message-contexts').query({ fixtureId }).set(parent);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      const [context] = res.body.items;
      expect(context.subject.personId).toBe(people.child.personId);
      expect(context.coaches.map((p: { personId: string }) => p.personId)).toEqual([
        coachId,
        assistantId,
      ]);
      expect(context.about).toMatchObject({
        type: 'fixture',
        id: fixtureId,
        title: 'Desert Foxes U9 vs Lions U9',
        status: 'canceled',
      });
      expect(context.canMessageCoach).toBe(true);
      // Nothing about a team the caller has no participant on, nor for a stranger.
      const none = await t.http.get('/v1/message-contexts').query({ fixtureId }).set(stranger);
      expect(none.body.items).toEqual([]);
      const other = await t.http
        .get('/v1/message-contexts')
        .query({ teamEntryId: otherTeamEntryId })
        .set(parent);
      expect(other.body.items).toEqual([]);
    });

    it('SPK-COMMS-010: a guardian opens the thread for a child they receive messages for; opening again returns the same thread; the open is audited', async () => {
      const first = await open(parent, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: people.child.personId,
      });
      expect(first.status).toBe(200);
      directId = first.body.id;
      expect(first.body).toMatchObject({
        kind: 'direct',
        viewerSide: 'family',
        contextName: 'Desert Foxes U9',
        messageCount: 0,
        unreadCount: 0,
        canPost: true,
        maxBodyLength: DEFAULT_MESSAGING_POLICY.maxBodyLength,
      });
      expect(first.body.family.personId).toBe(people.adult.personId);
      expect(first.body.subject.personId).toBe(people.child.personId);
      const again = await open(parent, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: people.child.personId,
      }).expect(200);
      expect(again.body.id).toBe(directId);
      const audits = await t.db
        .selectFrom('audit_records')
        .select(['action', 'details'])
        .where('target_type', '=', 'message_thread')
        .where('target_id', '=', directId)
        .execute();
      expect(audits).toHaveLength(1);
      expect(audits[0]?.action).toBe('communications.message_coach');
    });

    it('SPK-COMMS-010: who may open a thread: not for a child one holds no receive_messages over, not for a participant who is not on the team, not as the team’s own coach, not a child’s account', async () => {
      // Another family's child: no authority, and nothing revealed.
      const notMine = await open(parent, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: otherChildId,
      });
      expect(notMine.status).toBe(404);
      // One's own child, a team the child is not on.
      const notOnTeam = await open(parent, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: otherTeamEntryId,
        subjectPersonId: people.child.personId,
      });
      expect(notOnTeam.status).toBe(404);
      // A guardian without receive_messages (view only) is not the person coaches write to.
      const viewer = await adult();
      await createRelationshipFixture(t, {
        actorPersonId: viewer.id,
        subjectPersonId: people.child.personId,
        permissions: ['view'],
      });
      const viewOnly = await open(viewer.auth, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: people.child.personId,
      });
      expect(viewOnly.status).toBe(404);
      // The coach is on the roster as a player too, and still cannot write to themselves.
      await addRosterMemberFixture(t, { teamEntryId, personId: coachId });
      const self = await open(coach, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: coachId,
      });
      expect(self.status).toBe(400);
      expect(self.body.details.code).toBe('THREAD_WITH_OWN_TEAM');
      // A child with their own account never opens a thread, even for themselves.
      await createAccountFixture(t, { personId: otherChildId });
      const child = await authHeaderForPerson(t, otherChildId);
      const byChild = await open(child, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: otherChildId,
      });
      expect(byChild.status).toBe(403);
    });

    it('M 4d: the parent writes about the game; the coach reads it in the workspace with the event card and no contact detail of either side anywhere', async () => {
      const sent = await post(parent, directId, {
        body: 'Will there be a practice instead this week?',
        about: { type: 'fixture', id: fixtureId },
      });
      expect(sent.status).toBe(201);
      expect(sent.body).toMatchObject({
        seq: 1,
        authorSide: 'family',
        mine: true,
        withdrawn: false,
        readByOtherSide: false,
      });
      expect(sent.body.about).toMatchObject({
        id: fixtureId,
        title: 'Desert Foxes U9 vs Lions U9',
      });

      const list = await t.http.get('/v1/me/message-threads').query({ side: 'coach' }).set(coach);
      expect(list.status).toBe(200);
      expect(list.body.unreadTotal).toBe(1);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).toMatchObject({
        id: directId,
        viewerSide: 'coach',
        unreadCount: 1,
        lastMessagePreview: 'Will there be a practice instead this week?',
        lastMessageSide: 'family',
      });
      const messages = await t.http.get(`/v1/message-threads/${directId}/messages`).set(coach);
      expect(messages.status).toBe(200);
      expect(messages.body.items).toHaveLength(1);
      expect(messages.body.items[0]).toMatchObject({ mine: false, authorSide: 'family' });

      // The assistant coach (co-captain) is on the coach side too.
      await t.http.get(`/v1/message-threads/${directId}`).set(assistant).expect(200);

      for (const answer of [list, messages, sent]) {
        const text = JSON.stringify(answer.body);
        expect(text).not.toContain('dana.private@example.test');
        expect(text).not.toContain('+17025550142');
        expect(text).not.toMatch(/email|phone|contact/i);
      }
    });

    it('SPK-COMMS-010: who may read a thread: its adult and the team’s coaches; another family, a stranger, front desk staff and the other guardian get NOT_FOUND', async () => {
      for (const auth of [otherParent, stranger, frontDesk, manager]) {
        const res = await t.http.get(`/v1/message-threads/${directId}`).set(auth);
        expect(res.status).toBe(404);
        const list = await t.http.get(`/v1/message-threads/${directId}/messages`).set(auth);
        expect(list.status).toBe(404);
        const write = await post(auth, directId, { body: 'hello' });
        expect(write.status).toBe(404);
      }
      // A second guardian of the same child does not read the first guardian's conversation.
      const second = await adult();
      await createRelationshipFixture(t, {
        actorPersonId: second.id,
        subjectPersonId: people.child.personId,
        permissions: ['view', 'receive_messages'],
      });
      await t.http.get(`/v1/message-threads/${directId}`).set(second.auth).expect(404);
      const unknown = await t.http.get(`/v1/message-threads/${newId()}`).set(parent);
      expect(unknown.status).toBe(404);
    });

    it('SPK-COMMS-010: a new message reaches the other side as a protected in-app notice without the text; a second unread message adds no second notice; reading the thread reads the notice', async () => {
      await dispatchOutbox(t.app);
      expect(await noticesOf(coachId)).toHaveLength(1);
      const notice = await t.db
        .selectFrom('notifications')
        .selectAll()
        .where('organization_id', '=', org)
        .where('kind', '=', 'thread_message')
        .where('subject_id', '=', directId)
        .executeTakeFirstOrThrow();
      expect(notice.protected).toBe(true);
      expect(notice.subject_type).toBe('message_thread');
      expect(notice.title).toBe('New message: Desert Foxes U9');
      expect(notice.body).not.toContain('practice');
      // The co-captain hears too.
      expect(await noticesOf(assistantId)).toHaveLength(1);

      await post(parent, directId, { body: 'Maya is free on Wednesday.' }).expect(201);
      await dispatchOutbox(t.app);
      expect(await noticesOf(coachId)).toHaveLength(1);

      const before = await t.http.get('/v1/me/inbox/unread-count').set(coach).expect(200);
      expect(before.body.unread).toBe(1);
      const read = await t.http
        .post(`/v1/message-threads/${directId}/read`)
        .set(coach)
        .set('Idempotency-Key', key())
        .send({ throughSeq: 2 });
      expect(read.status).toBe(200);
      expect(read.body.unreadCount).toBe(0);
      const after = await t.http.get('/v1/me/inbox/unread-count').set(coach).expect(200);
      expect(after.body.unread).toBe(0);

      // The parent now sees "Read" on both messages.
      const mine = await t.http.get(`/v1/message-threads/${directId}/messages`).set(parent);
      expect(mine.body.items.map((m: { readByOtherSide: boolean }) => m.readByOtherSide)).toEqual([
        true,
        true,
      ]);
    });

    it('M 4d: the coach answers in the same thread; the parent has one unread message and one notice, and the thread list carries the unread count', async () => {
      const answer = await post(coach, directId, { body: 'Yes! Extra practice Wed 5:30.' });
      expect(answer.status).toBe(201);
      expect(answer.body).toMatchObject({ seq: 3, authorSide: 'coach', mine: true });
      await dispatchOutbox(t.app);
      const list = await t.http.get('/v1/me/message-threads').set(parent).expect(200);
      expect(list.body.unreadTotal).toBe(1);
      expect(list.body.items[0]).toMatchObject({ id: directId, viewerSide: 'family' });
      const inbox = await noticesOf(people.adult.personId);
      expect(inbox).toHaveLength(1);
      // A later position than the thread holds is read as "everything".
      await t.http
        .post(`/v1/message-threads/${directId}/read`)
        .set(parent)
        .set('Idempotency-Key', key())
        .send({ throughSeq: 99 })
        .expect(200);
      const again = await t.http.get('/v1/me/message-threads').set(parent).expect(200);
      expect(again.body.unreadTotal).toBe(0);
    });

    it('SPK-COMMS-010: a message is limited in length by policy, refuses control characters, and names only a game of its own team', async () => {
      const long = await post(parent, directId, {
        body: 'x'.repeat(DEFAULT_MESSAGING_POLICY.maxBodyLength + 1),
      });
      expect(long.status).toBe(400);
      expect(long.body.details.code).toBe('MESSAGE_TOO_LONG');
      const empty = await post(parent, directId, { body: '   ' });
      expect(empty.status).toBe(400);
      const control = await post(parent, directId, { body: 'bad\u0000text' });
      expect(control.status).toBe(400);
      const season = await createSeasonFixture(t, {});
      const elsewhere = await createTeamEntryFixture(t, {
        seasonId: season.seasonId,
        captainPersonId: (await adult()).id,
      });
      const foreign = await createFixtureFixture(t, {
        seasonId: season.seasonId,
        homeEntryId: elsewhere.teamEntryId,
      });
      const about = await post(parent, directId, {
        body: 'About another game',
        about: { type: 'fixture', id: foreign },
      });
      expect(about.status).toBe(400);
      expect(about.body.details.code).toBe('THREAD_EVENT_NOT_OF_TEAM');
    });

    it('SPK-COMMS-010: withdrawing is a correction: only the author may; participants stop seeing the text; the message row itself never changes', async () => {
      const sent = await post(parent, directId, { body: 'Sent by mistake' }).expect(201);
      const byCoach = await t.http
        .post(`/v1/message-threads/${directId}/messages/${sent.body.id}/withdraw`)
        .set(coach)
        .set('Idempotency-Key', key())
        .send({});
      expect(byCoach.status).toBe(403);
      const withdrawn = await t.http
        .post(`/v1/message-threads/${directId}/messages/${sent.body.id}/withdraw`)
        .set(parent)
        .set('Idempotency-Key', key())
        .send({ reason: 'Wrong thread' });
      expect(withdrawn.status).toBe(200);
      expect(withdrawn.body).toMatchObject({ withdrawn: true, body: null });
      // Twice is not an error and adds nothing.
      await t.http
        .post(`/v1/message-threads/${directId}/messages/${sent.body.id}/withdraw`)
        .set(parent)
        .set('Idempotency-Key', key())
        .send({})
        .expect(200);
      const corrections = await t.db
        .selectFrom('thread_message_withdrawals')
        .selectAll()
        .where('message_id', '=', sent.body.id)
        .execute();
      expect(corrections).toHaveLength(1);
      const stored = await t.db
        .selectFrom('thread_messages')
        .select('body')
        .where('id', '=', sent.body.id)
        .executeTakeFirstOrThrow();
      expect(stored.body).toBe('Sent by mistake');
      const seen = await t.http.get(`/v1/message-threads/${directId}/messages`).set(coach);
      const row = seen.body.items.find((m: { id: string }) => m.id === sent.body.id);
      expect(row).toMatchObject({ withdrawn: true, body: null });
      const thread = await t.http.get(`/v1/message-threads/${directId}`).set(coach).expect(200);
      expect(thread.body.lastMessagePreview).toBeNull();
    });

    describe('the team thread (M 1i "Team chat", staff "Team messages")', () => {
      let teamThreadId: string;
      let postId: string;

      it('SPK-COMMS-010: only a coach of the team opens and posts to the team thread; a parent cannot post to everyone', async () => {
        const byParent = await open(parent, {
          kind: 'team',
          contextType: 'team_entry',
          contextId: teamEntryId,
        });
        expect(byParent.status).toBe(404);
        const opened = await open(coach, {
          kind: 'team',
          contextType: 'team_entry',
          contextId: teamEntryId,
        });
        expect(opened.status).toBe(200);
        teamThreadId = opened.body.id;
        expect(opened.body).toMatchObject({ kind: 'team', viewerSide: 'coach', canPost: true });
        const posted = await post(coach, teamThreadId, {
          body: 'Game on Saturday: arrive by 8:40.',
          about: { type: 'fixture', id: fixtureId },
        });
        expect(posted.status).toBe(201);
        postId = posted.body.id;
        // The roster's two children; the coach, on the roster as a player too, is not counted.
        expect(posted.body).toMatchObject({ readCount: 0, audienceCount: 2, replies: [] });

        const view = await t.http.get(`/v1/message-threads/${teamThreadId}`).set(parent);
        expect(view.status).toBe(200);
        expect(view.body).toMatchObject({ viewerSide: 'family', canPost: false, unreadCount: 1 });
        const refused = await post(parent, teamThreadId, { body: 'Reply all' });
        expect(refused.status).toBe(403);
        expect(refused.body.details.code).toBe('TEAM_THREAD_COACH_ONLY');
        await t.http.get(`/v1/message-threads/${teamThreadId}`).set(stranger).expect(404);
      });

      it('SPK-COMMS-010: the team’s families hear of the post through their inbox (guardians of the players), and the parent’s context of the game names the team thread', async () => {
        await dispatchOutbox(t.app);
        const inbox = await noticesOf(people.adult.personId);
        expect(inbox.length).toBeGreaterThanOrEqual(2);
        expect(await noticesOf(otherParentId)).toHaveLength(1);
        const contexts = await t.http.get('/v1/message-contexts').query({ fixtureId }).set(parent);
        expect(contexts.body.items[0]).toMatchObject({
          teamThreadId,
          directThreadId: directId,
        });
      });

      it('SPK-COMMS-010: a parent’s answer to a post lives in the family’s direct thread: the coach sees it under the post, another family never does', async () => {
        const reply = await post(parent, directId, {
          body: 'We will be ten minutes late.',
          replyToMessageId: postId,
        });
        expect(reply.status).toBe(201);
        expect(reply.body.replyTo).toMatchObject({ messageId: postId, threadId: teamThreadId });

        const forCoach = await t.http
          .get(`/v1/message-threads/${teamThreadId}/messages`)
          .set(coach);
        expect(forCoach.body.items).toHaveLength(1);
        expect(forCoach.body.items[0].replies).toHaveLength(1);
        expect(forCoach.body.items[0].replies[0]).toMatchObject({
          threadId: directId,
          authorSide: 'family',
          body: 'We will be ten minutes late.',
        });
        expect(forCoach.body.items[0].replies[0].subject.personId).toBe(people.child.personId);

        const forOther = await t.http
          .get(`/v1/message-threads/${teamThreadId}/messages`)
          .set(otherParent);
        expect(forOther.status).toBe(200);
        expect(forOther.body.items[0].replies).toEqual([]);
        expect(forOther.body.items[0].readCount).toBeNull();
        const forParent = await t.http
          .get(`/v1/message-threads/${teamThreadId}/messages`)
          .set(parent);
        expect(forParent.body.items[0].replies).toHaveLength(1);

        // An answer can only name a post of the same team, from a direct thread.
        const wrong = await post(parent, directId, { body: 'x', replyToMessageId: reply.body.id });
        expect(wrong.status).toBe(400);
        expect(wrong.body.details.code).toBe('THREAD_REPLY_TARGET');
      });

      it('SPK-COMMS-010: read counts count participants, not accounts: "Read by 1 of 2" after one family reads', async () => {
        await t.http
          .post(`/v1/message-threads/${teamThreadId}/read`)
          .set(otherParent)
          .set('Idempotency-Key', key())
          .send({ throughSeq: 1 })
          .expect(200);
        const forCoach = await t.http
          .get(`/v1/message-threads/${teamThreadId}/messages`)
          .set(coach);
        expect(forCoach.body.items[0]).toMatchObject({ readCount: 1, audienceCount: 2 });
      });
    });

    it('SPK-COMMS-010 (SPK-IAM-006): a guardian whose grant ended, and a coach who left the team, stop reading at once', async () => {
      const guardian = await adult();
      const child = await createPersonFixture(t, { kind: 'child' });
      const relation = await createRelationshipFixture(t, {
        actorPersonId: guardian.id,
        subjectPersonId: child,
        permissions: ['view', 'receive_messages'],
      });
      await addRosterMemberFixture(t, { teamEntryId, personId: child });
      const opened = await open(guardian.auth, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: child,
      }).expect(200);
      await post(guardian.auth, opened.body.id, { body: 'Hello coach' }).expect(201);
      t.clock.advance(60_000);
      await t.db
        .updateTable('access_grants')
        .set({ effective_to: t.clock.now() })
        .where('id', '=', relation.grantIds.receive_messages as string)
        .execute();
      await t.http.get(`/v1/message-threads/${opened.body.id}`).set(guardian.auth).expect(404);
      await post(guardian.auth, opened.body.id, { body: 'Still there?' }).expect(404);
      const list = await t.http.get('/v1/me/message-threads').set(guardian.auth).expect(200);
      expect(list.body.items).toEqual([]);

      // The co-captain's role ends: the threads are no longer theirs.
      await t.db
        .updateTable('team_roles')
        .set({
          effective_to: t.clock.now(),
          ended_by: JSON.stringify({ kind: 'system', actorLabel: 'test.fixture' }),
          ended_reason: 'Left the team',
        })
        .where('team_entry_id', '=', teamEntryId)
        .where('person_id', '=', assistantId)
        .execute();
      await t.http.get(`/v1/message-threads/${directId}`).set(assistant).expect(404);
      const none = await t.http.get('/v1/me/message-threads').set(assistant).expect(200);
      expect(none.body.items).toEqual([]);
    });

    it('SPK-COMMS-010: safeguarding review: the named roles read a team’s threads with the original text of withdrawn messages, a reason is required, each thread read is audited, and it is never replayed from the idempotency store', async () => {
      const denied = await t.http
        .post('/v1/message-thread-reviews')
        .set(frontDesk)
        .set('Idempotency-Key', key())
        .send({
          contextType: 'team_entry',
          contextId: teamEntryId,
          reason: 'A parent complained.',
        });
      expect(denied.status).toBe(403);
      const noReason = await t.http
        .post('/v1/message-thread-reviews')
        .set(manager)
        .set('Idempotency-Key', key())
        .send({ contextType: 'team_entry', contextId: teamEntryId });
      expect(noReason.status).toBe(400);
      const reviewKey = key();
      const body = {
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: people.child.personId,
        reason: 'A parent raised a concern about this conversation.',
      };
      const review = await t.http
        .post('/v1/message-thread-reviews')
        .set(manager)
        .set('Idempotency-Key', reviewKey)
        .send(body);
      expect(review.status).toBe(200);
      const direct = review.body.threads.find((th: { id: string }) => th.id === directId);
      expect(direct).toBeDefined();
      expect(review.body.threads.map((th: { kind: string }) => th.kind).sort()).toEqual([
        'direct',
        'team',
      ]);
      const withdrawn = direct.messages.find((m: { withdrawal: unknown }) => m.withdrawal !== null);
      expect(withdrawn.body).toBe('Sent by mistake');
      expect(withdrawn.withdrawal.reason).toBe('Wrong thread');
      const audits = await t.db
        .selectFrom('audit_records')
        .select(['target_id', 'reason', 'details'])
        .where('action', '=', 'communications.review_message_threads')
        .execute();
      expect(audits.map((a) => a.target_id).sort()).toEqual(
        review.body.threads.map((th: { id: string }) => th.id).sort(),
      );
      expect(audits.every((a) => a.reason === body.reason)).toBe(true);
      expect(JSON.stringify(audits)).not.toContain('Sent by mistake');
      const replay = await t.http
        .post('/v1/message-thread-reviews')
        .set(manager)
        .set('Idempotency-Key', reviewKey)
        .send(body);
      expect(replay.status).toBe(409);
      expect(replay.body.code).toBe('IDEMPOTENCY_SECRET_WITHHELD');
      const stored = await t.db
        .selectFrom('idempotency_keys')
        .select('response_body')
        .where('idempotency_key', '=', reviewKey)
        .executeTakeFirstOrThrow();
      expect(stored.response_body).not.toHaveProperty('threads');
      expect(JSON.stringify(stored)).not.toContain('Sent by mistake');
    });

    it('SPK-COMMS-010: an author is rate limited by policy: the eleventh message within a minute answers RATE_LIMITED with the wait, and the next minute accepts again', async () => {
      const writer = await adult();
      const child = await createPersonFixture(t, { kind: 'child' });
      await createRelationshipFixture(t, {
        actorPersonId: writer.id,
        subjectPersonId: child,
        permissions: ['receive_messages'],
      });
      await addRosterMemberFixture(t, { teamEntryId, personId: child });
      const opened = await open(writer.auth, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: child,
      }).expect(200);
      const limit = DEFAULT_MESSAGING_POLICY.messageRates[0]?.limit ?? 0;
      for (let i = 0; i < limit; i += 1) {
        await post(writer.auth, opened.body.id, { body: `message ${i + 1}` }).expect(201);
        t.clock.advance(1000);
      }
      const refused = await post(writer.auth, opened.body.id, { body: 'one too many' });
      expect(refused.status).toBe(429);
      expect(refused.body.code).toBe('RATE_LIMITED');
      expect(refused.body.details.retryAfterSeconds).toBe(50);
      t.clock.advance(51_000);
      await post(writer.auth, opened.body.id, { body: 'after the wait' }).expect(201);
    });

    it('SPK-COMMS-010: the rate limit holds across threads: an author posting at once to several of their threads gets exactly the limit accepted and the rest RATE_LIMITED', async () => {
      const writer = await adult();
      const threads: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const child = await createPersonFixture(t, { kind: 'child' });
        await createRelationshipFixture(t, {
          actorPersonId: writer.id,
          subjectPersonId: child,
          permissions: ['receive_messages'],
        });
        await addRosterMemberFixture(t, { teamEntryId, personId: child });
        const opened = await open(writer.auth, {
          kind: 'direct',
          contextType: 'team_entry',
          contextId: teamEntryId,
          subjectPersonId: child,
        }).expect(200);
        threads.push(opened.body.id as string);
      }
      const limit = DEFAULT_MESSAGING_POLICY.messageRates[0]?.limit ?? 0;
      const attempts = limit + 2;
      // All at once, spread over the three threads: each thread's row lock alone would let every
      // thread count before the others commit (PostgreSQL); the per-author lock orders them.
      const results = await Promise.all(
        Array.from({ length: attempts }, (_, i) =>
          post(writer.auth, threads[i % threads.length] as string, { body: `at once ${i + 1}` }),
        ),
      );
      const statuses = results.map((r) => r.status);
      expect(statuses.filter((s) => s === 201)).toHaveLength(limit);
      expect(statuses.filter((s) => s === 429)).toHaveLength(attempts - limit);
      for (const refused of results.filter((r) => r.status === 429)) {
        expect(refused.body.code).toBe('RATE_LIMITED');
      }
      // The database holds exactly the accepted messages, in no more than the three threads.
      const stored = await t.db
        .selectFrom('thread_messages')
        .select('thread_id')
        .where('organization_id', '=', org)
        .where('author_person_id', '=', writer.id)
        .execute();
      expect(stored).toHaveLength(limit);
      expect(new Set(stored.map((m) => m.thread_id)).size).toBe(threads.length);
    });

    it('SPK-COMMS-010: turned off again, conversations stay readable and messages can still be withdrawn, and nothing new can be written', async () => {
      const mineBefore = await post(parent, directId, { body: 'Before the switch' }).expect(201);
      await t.disableCapability('coach_messaging');
      try {
        const thread = await t.http.get(`/v1/message-threads/${directId}`).set(parent).expect(200);
        expect(thread.body.canPost).toBe(false);
        await t.http.get(`/v1/message-threads/${directId}/messages`).set(coach).expect(200);
        const refused = await post(parent, directId, { body: 'After the switch' });
        expect(refused.status).toBe(403);
        expect(refused.body.details.code).toBe('CAPABILITY_DISABLED');
        await t.http
          .post(`/v1/message-threads/${directId}/messages/${mineBefore.body.id}/withdraw`)
          .set(parent)
          .set('Idempotency-Key', key())
          .send({})
          .expect(200);
        await t.http
          .post(`/v1/message-threads/${directId}/read`)
          .set(coach)
          .set('Idempotency-Key', key())
          .send({ throughSeq: 50 })
          .expect(200);
      } finally {
        await t.enableCapability('coach_messaging');
      }
    });
  });
});
