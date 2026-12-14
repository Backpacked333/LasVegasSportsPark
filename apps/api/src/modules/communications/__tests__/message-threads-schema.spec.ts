import { newId } from '@sportspark/contracts';
import {
  isCheckViolation,
  isForeignKeyViolation,
  isUniqueViolation,
  json,
  pgConstraintName,
  pgErrorCode,
  seedOrganization,
  type Db,
} from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing';
import { IdentityModule, createPersonFixture } from '../../identity';

const RESTRICT_VIOLATION = '23001';
const caught = (promise: Promise<unknown>): Promise<unknown> => promise.catch((e: unknown) => e);

/**
 * SPK-COMMS-010 (proposed amendment PA-12), migrations 1073, 1074 and 0021: integrity that matters
 * is enforced by the database (engineering conventions, §4.7). Each test proves PostgreSQL refuses
 * the violation whatever a service does.
 */
describe('message threads: schema invariants (migrations 1073, 1074, 0021; SPK-COMMS-010)', () => {
  let t: TestApp;
  let db: Db;
  let org: string;
  let adult: string;
  let child: string;
  let coach: string;
  const actor = json({ kind: 'system', actorLabel: 'test' });

  beforeAll(async () => {
    t = await createTestApp({ imports: [IdentityModule], clockStart: '2026-11-20T12:00:00Z' });
    db = t.db;
    org = t.organizationId;
    adult = await createPersonFixture(t, { kind: 'adult' });
    child = await createPersonFixture(t, { kind: 'child' });
    coach = await createPersonFixture(t, { kind: 'adult' });
  });
  afterAll(async () => {
    await t.close();
  });

  const now = () => t.clock.now();

  function thread(
    over: Partial<{
      organizationId: string;
      kind: 'direct' | 'team';
      contextId: string;
      customer: string | null;
      subject: string | null;
      contextType: string;
    }> = {},
  ): Promise<string> {
    const id = newId();
    const kind = over.kind ?? 'direct';
    return db
      .insertInto('message_threads')
      .values({
        id,
        organization_id: over.organizationId ?? org,
        kind,
        context_type: (over.contextType ?? 'team_entry') as 'team_entry',
        context_id: over.contextId ?? newId(),
        customer_person_id:
          over.customer !== undefined ? over.customer : kind === 'direct' ? adult : null,
        subject_person_id:
          over.subject !== undefined ? over.subject : kind === 'direct' ? child : null,
        opened_by: actor,
      })
      .execute()
      .then(() => id);
  }

  function message(
    threadId: string,
    over: Partial<{
      organizationId: string;
      threadKind: 'direct' | 'team';
      seq: number;
      side: 'family' | 'coach';
      author: string;
      body: string;
      aboutType: 'fixture' | null;
      aboutId: string | null;
      replyTo: string | null;
    }> = {},
  ): Promise<string> {
    const id = newId();
    return db
      .insertInto('thread_messages')
      .values({
        id,
        organization_id: over.organizationId ?? org,
        thread_id: threadId,
        thread_kind: over.threadKind ?? 'direct',
        seq: over.seq ?? 1,
        author_person_id: over.author ?? adult,
        author_side: over.side ?? 'family',
        body: over.body ?? 'Hello',
        about_type: over.aboutType ?? null,
        about_id: over.aboutId ?? null,
        reply_to_message_id: over.replyTo ?? null,
        correlation_id: null,
        created_at: now(),
      })
      .execute()
      .then(() => id);
  }

  it('one team thread per team, and one direct thread per team, adult and participant', async () => {
    const team = newId();
    await thread({ kind: 'team', contextId: team });
    const second = await caught(thread({ kind: 'team', contextId: team }));
    expect(isUniqueViolation(second)).toBe(true);
    expect(pgConstraintName(second)).toBe('message_threads_team_once_idx');
    await thread({ contextId: team });
    const again = await caught(thread({ contextId: team }));
    expect(isUniqueViolation(again)).toBe(true);
    expect(pgConstraintName(again)).toBe('message_threads_direct_once_idx');
    // Another participant of the same adult is another thread.
    await thread({ contextId: team, subject: adult });
  });

  it('a direct thread names its adult and participant, a team thread names neither; the kinds and context types are closed lists', async () => {
    for (const bad of [
      { kind: 'direct' as const, customer: null },
      { kind: 'direct' as const, subject: null },
      { kind: 'team' as const, customer: adult, subject: child },
    ]) {
      const error = await caught(thread(bad));
      expect(isCheckViolation(error), JSON.stringify(bad)).toBe(true);
      expect(pgConstraintName(error)).toBe('message_threads_parties_check');
    }
    expect(isCheckViolation(await caught(thread({ kind: 'group' as 'team' })))).toBe(true);
    expect(isCheckViolation(await caught(thread({ contextType: 'offering' })))).toBe(true);
  });

  it('§4.3: a thread and a message cannot point at another organization’s person or thread', async () => {
    const other = await seedOrganization(db, { slug: `other-${newId()}` });
    const foreignAdult = await createPersonFixture(t, {
      kind: 'adult',
      organizationId: other.organizationId,
    });
    expect(isForeignKeyViolation(await caught(thread({ customer: foreignAdult })))).toBe(true);
    expect(isForeignKeyViolation(await caught(thread({ subject: foreignAdult })))).toBe(true);
    const own = await thread();
    expect(
      isForeignKeyViolation(
        await caught(message(own, { organizationId: other.organizationId, author: foreignAdult })),
      ),
    ).toBe(true);
    expect(isForeignKeyViolation(await caught(message(own, { author: foreignAdult })))).toBe(true);
  });

  it('a thread never changes its kind, context or parties, never moves its counter back, and is never deleted', async () => {
    const id = await thread();
    for (const patch of [
      { kind: 'team' as const, customer_person_id: null, subject_person_id: null },
      { context_id: newId() },
      { customer_person_id: coach },
      { subject_person_id: adult },
    ]) {
      const error = await caught(
        db.updateTable('message_threads').set(patch).where('id', '=', id).execute(),
      );
      expect(pgErrorCode(error), JSON.stringify(Object.keys(patch))).toBe(RESTRICT_VIOLATION);
    }
    await db.updateTable('message_threads').set({ last_seq: 2 }).where('id', '=', id).execute();
    const back = await caught(
      db.updateTable('message_threads').set({ last_seq: 1 }).where('id', '=', id).execute(),
    );
    expect(pgErrorCode(back)).toBe(RESTRICT_VIOLATION);
    const removed = await caught(db.deleteFrom('message_threads').where('id', '=', id).execute());
    expect(pgErrorCode(removed)).toBe(RESTRICT_VIOLATION);
  });

  it('only the coach side posts to a team thread: a family message there is refused, also when it lies about the thread’s kind', async () => {
    const team = await thread({ kind: 'team' });
    const family = await caught(message(team, { threadKind: 'team', side: 'family' }));
    expect(isCheckViolation(family)).toBe(true);
    expect(pgConstraintName(family)).toBe('thread_messages_team_author_check');
    // Claiming the team thread is a direct one fails the composite key to the thread.
    const lying = await caught(message(team, { threadKind: 'direct', side: 'family' }));
    expect(isForeignKeyViolation(lying)).toBe(true);
    await message(team, { threadKind: 'team', side: 'coach', author: coach });
  });

  it('a message has one position in its thread, a body within the ceiling, a whole event reference, and answers only from a direct thread', async () => {
    const id = await thread();
    const first = await message(id, { seq: 1 });
    const duplicate = await caught(message(id, { seq: 1 }));
    expect(isUniqueViolation(duplicate)).toBe(true);
    expect(isCheckViolation(await caught(message(id, { seq: 0 })))).toBe(true);
    expect(isCheckViolation(await caught(message(id, { seq: 2, body: '' })))).toBe(true);
    expect(isCheckViolation(await caught(message(id, { seq: 2, body: 'x'.repeat(4001) })))).toBe(
      true,
    );
    const half = await caught(message(id, { seq: 2, aboutType: 'fixture', aboutId: null }));
    expect(pgConstraintName(half)).toBe('thread_messages_about_check');
    expect(isCheckViolation(await caught(message(id, { seq: 2, side: 'desk' as 'coach' })))).toBe(
      true,
    );
    const team = await thread({ kind: 'team' });
    const reply = await caught(
      message(team, { threadKind: 'team', side: 'coach', author: coach, replyTo: first }),
    );
    expect(pgConstraintName(reply)).toBe('thread_messages_reply_private_check');
    expect(isForeignKeyViolation(await caught(message(id, { seq: 2, replyTo: newId() })))).toBe(
      true,
    );
  });

  it('messages and withdrawals are append-only, and a message is withdrawn at most once', async () => {
    const id = await thread();
    const sent = await message(id);
    const edited = await caught(
      db.updateTable('thread_messages').set({ body: 'Edited' }).where('id', '=', sent).execute(),
    );
    expect(pgErrorCode(edited)).toBe(RESTRICT_VIOLATION);
    const deleted = await caught(db.deleteFrom('thread_messages').where('id', '=', sent).execute());
    expect(pgErrorCode(deleted)).toBe(RESTRICT_VIOLATION);
    const withdraw = () =>
      db
        .insertInto('thread_message_withdrawals')
        .values({
          id: newId(),
          organization_id: org,
          message_id: sent,
          withdrawn_by_person_id: adult,
          withdrawn_by: actor,
          reason: null,
          created_at: now(),
        })
        .execute();
    await withdraw();
    expect(isUniqueViolation(await caught(withdraw()))).toBe(true);
    const changed = await caught(
      db
        .updateTable('thread_message_withdrawals')
        .set({ reason: 'Changed' })
        .where('message_id', '=', sent)
        .execute(),
    );
    expect(pgErrorCode(changed)).toBe(RESTRICT_VIOLATION);
    const undone = await caught(
      db.deleteFrom('thread_message_withdrawals').where('message_id', '=', sent).execute(),
    );
    expect(pgErrorCode(undone)).toBe(RESTRICT_VIOLATION);
  });

  it('a read position is one per reader and participant, never moves back, and a coach reads for themselves only', async () => {
    const id = await thread();
    const cursor = (over: Partial<{ side: 'family' | 'coach'; reader: string; for: string }>) =>
      db
        .insertInto('thread_read_cursors')
        .values({
          id: newId(),
          organization_id: org,
          thread_id: id,
          reader_person_id: over.reader ?? adult,
          acting_for_person_id: over.for ?? child,
          side: over.side ?? 'family',
          read_through_seq: 3,
          read_at: now(),
        })
        .execute();
    await cursor({});
    expect(isUniqueViolation(await caught(cursor({})))).toBe(true);
    const back = await caught(
      db
        .updateTable('thread_read_cursors')
        .set({ read_through_seq: 2 })
        .where('thread_id', '=', id)
        .execute(),
    );
    expect(pgErrorCode(back)).toBe(RESTRICT_VIOLATION);
    const proxy = await caught(cursor({ side: 'coach', reader: coach, for: child }));
    expect(pgConstraintName(proxy)).toBe('thread_read_cursors_coach_self_check');
    await cursor({ side: 'coach', reader: coach, for: coach });
  });

  it('migration 1074: `thread_message` is a notification kind and an unknown kind is still refused', async () => {
    const notice = (kind: string) =>
      db
        .insertInto('notifications')
        .values({
          id: newId(),
          organization_id: org,
          facility_id: null,
          kind: kind as 'thread_message',
          category: 'operational',
          subject_type: 'message_thread',
          subject_id: newId(),
          audience: json({ subjectPersonIds: [adult] }),
          title: 'New message',
          body: 'Open Messages to read it.',
          created_by: actor,
          created_by_person_id: null,
          source_event_id: null,
          scheduled_for: null,
          supersedes_notification_id: null,
          superseded_by_notification_id: null,
          suppression_reason: null,
          queued_at: null,
          dispatched_at: null,
          suppressed_at: null,
          correlation_id: null,
          operation_id: null,
        })
        .execute();
    await notice('thread_message');
    expect(isCheckViolation(await caught(notice('chat')))).toBe(true);
  });

  it('migration 0021: the `coach_messaging` switch is accepted with DEC-016 or DEC-108 and with no other decision', async () => {
    const other = await seedOrganization(db, { slug: `cap-${newId()}` });
    const change = (organizationId: string, reference: string) =>
      db
        .insertInto('organization_capabilities')
        .values({
          organization_id: organizationId,
          capability: 'coach_messaging',
          enabled: true,
          decision_reference: reference,
          reason: 'test',
          changed_by: actor,
          changed_at: now(),
          revision: 1,
        })
        .execute();
    await change(org, 'DEC-108');
    const wrong = await caught(change(other.organizationId, 'DEC-104'));
    expect(isCheckViolation(wrong)).toBe(true);
    expect(pgConstraintName(wrong)).toBe('organization_capabilities_applicability');
    await change(other.organizationId, 'DEC-016');
  });
});
