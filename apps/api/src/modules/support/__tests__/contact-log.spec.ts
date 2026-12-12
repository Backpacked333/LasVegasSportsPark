import { newId, type ContactLogEntry, type TimelineEntry } from '@sportspark/contracts';
import { json } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import {
  adultCustomer,
  childOf,
  expectPgError,
  get,
  key,
  otherOrganization,
  post,
  staffMember,
  supportTestApp,
  type Actor,
} from './support';

/**
 * PA-19 part 2 (SPK-SUPPORT-004, DEC-122; handoff S 2c "Call family", S 4c): the staff contact
 * log. Proposed behaviour behind the `contact_log` switch; reads stay open with it off.
 */
describe('contact log (PA-19, SPK-SUPPORT-004)', () => {
  let t: TestApp;
  let desk: Actor;
  let programManager: Actor;
  let manager: Actor;
  let coach: Actor;
  let parent: Actor;
  let childId: string;
  let other: Awaited<ReturnType<typeof otherOrganization>>;
  const offerId = newId();

  beforeAll(async () => {
    t = await supportTestApp();
    await t.enableCapability('contact_log');
    desk = await staffMember(t, ['front_desk']);
    programManager = await staffMember(t, ['program_manager']);
    manager = await staffMember(t, ['general_manager']);
    coach = await staffMember(t, ['coach']);
    parent = await adultCustomer(t, { givenName: 'Ana', familyName: 'Alvarez' });
    childId = await childOf(t, [parent], { givenName: 'Cleo', familyName: 'Alvarez' });
    other = await otherOrganization(t);
  });
  afterAll(async () => {
    await t.close();
  });

  const logCall = (actor: Actor, body: object = {}) =>
    post(t, '/v1/contact-log', actor, {
      personId: parent.personId,
      subject: { type: 'waitlist_offer', id: offerId },
      ...body,
    });

  it('SPK-SUPPORT-004: staff log a call about an offer; it is read on the offer and on the person, with who and when', async () => {
    const logged = await logCall(programManager, { outcome: 'no_answer' });
    expect(logged.status, JSON.stringify(logged.body)).toBe(201);
    const entry = logged.body as ContactLogEntry;
    expect(entry).toMatchObject({
      personId: parent.personId,
      channel: 'phone',
      outcome: 'no_answer',
      subject: { type: 'waitlist_offer', id: offerId },
      contactedAt: t.clock.now().toISOString(),
      recordedByPersonId: programManager.personId,
      mine: true,
      retractedAt: null,
    });
    // The rows of a list ask by subject; the desk reads the same entry (not theirs).
    const bySubject = await get(
      t,
      `/v1/contact-log?subjectType=waitlist_offer&subjectIds=${offerId},${newId()}`,
      desk,
    );
    expect(bySubject.status, JSON.stringify(bySubject.body)).toBe(200);
    expect(bySubject.body.items).toHaveLength(1);
    expect(bySubject.body.items[0]).toMatchObject({ id: entry.id, mine: false });
    const byPerson = await get(t, `/v1/contact-log?personId=${parent.personId}`, desk);
    expect(byPerson.body.items.map((e: ContactLogEntry) => e.id)).toEqual([entry.id]);
    // Audited; the audit names the entry, not the person or anything said.
    const audit = await t.db
      .selectFrom('audit_records')
      .selectAll()
      .where('action', '=', 'support.log_contact')
      .where('target_id', '=', entry.id)
      .executeTakeFirstOrThrow();
    expect(JSON.stringify(audit.details)).not.toContain(parent.personId);
  });

  it('SPK-SUPPORT-004: the household timeline shows the call (S 4c)', async () => {
    t.clock.advance(60_000);
    const about = await logCall(desk, { personId: parent.personId, outcome: 'reached' });
    expect(about.status).toBe(201);
    const timeline = await get(t, `/v1/customers/${parent.personId}/timeline?limit=50`, desk);
    expect(timeline.status, JSON.stringify(timeline.body)).toBe(200);
    const calls = (timeline.body.entries as TimelineEntry[]).filter(
      (e) => e.record.type === 'contact_log_entry',
    );
    expect(calls.map((e) => e.title)).toEqual([
      'Called about a waitlist offer · reached',
      'Called about a waitlist offer · no answer',
    ]);
    expect(calls[0]).toMatchObject({
      category: 'support',
      kind: 'contact.phone',
      personId: parent.personId,
      record: { type: 'contact_log_entry', id: about.body.id },
    });
    expect(
      timeline.body.sources.find((s: { source: string }) => s.source === 'support.contact_log'),
    ).toMatchObject({ status: 'ok', count: 2 });
  });

  it('SPK-SUPPORT-004: staff-only and private: customers, other roles and other organizations learn nothing', async () => {
    // The family itself never sees the staff log, and cannot write to it.
    expect((await get(t, `/v1/contact-log?personId=${parent.personId}`, parent)).status).toBe(404);
    expect((await logCall(parent)).status).toBe(404);
    // A role that does not read contact details (a coach) is refused the same way.
    expect((await get(t, `/v1/contact-log?personId=${parent.personId}`, coach)).status).toBe(404);
    expect((await logCall(coach)).status).toBe(404);
    // Another organization's staff see nothing of this one's people or subjects.
    const outsider = await staffMember(t, ['general_manager'], {
      organizationId: other.organizationId,
    });
    expect((await get(t, `/v1/contact-log?personId=${parent.personId}`, outsider)).status).toBe(
      404,
    );
    const theirs = await get(
      t,
      `/v1/contact-log?subjectType=waitlist_offer&subjectIds=${offerId}`,
      outsider,
    );
    expect(theirs.status).toBe(200);
    expect(theirs.body.items).toEqual([]);
    // A person who does not exist reads exactly like one the caller may not see.
    expect((await logCall(desk, { personId: newId() })).status).toBe(404);
    // Validation: a query names a person or the subjects of one type.
    expect((await get(t, '/v1/contact-log', desk)).status).toBe(400);
    expect((await get(t, `/v1/contact-log?subjectIds=${offerId}`, desk)).status).toBe(400);
  });

  it('SPK-SUPPORT-004: an entry logged in error is taken back by a new row with a reason; nothing is edited or deleted', async () => {
    const mistake = await logCall(desk, { personId: parent.personId });
    expect(mistake.status).toBe(201);
    const id = mistake.body.id as string;
    // Another desk colleague may not take it back; a manager may; the recorder may.
    const colleague = await staffMember(t, ['front_desk']);
    expect(
      (await post(t, `/v1/contact-log/${id}/retract`, colleague, { reason: 'not mine' })).status,
    ).toBe(403);
    expect((await post(t, `/v1/contact-log/${id}/retract`, desk, {})).status).toBe(400);
    const retractKey = key();
    const retracted = await post(
      t,
      `/v1/contact-log/${id}/retract`,
      desk,
      { reason: 'Logged on the wrong family' },
      retractKey,
    );
    expect(retracted.status, JSON.stringify(retracted.body)).toBe(200);
    expect(retracted.body).toMatchObject({ id, retractedAt: t.clock.now().toISOString() });
    // Again (a new key): it is already retracted, and stays retracted once.
    const again = await post(t, `/v1/contact-log/${id}/retract`, manager, { reason: 'again' });
    expect(again.status).toBe(200);
    const rows = await t.db
      .selectFrom('contact_log_entries')
      .selectAll()
      .where('corrects_id', '=', id)
      .execute();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'retraction', reason: 'Logged on the wrong family' });
    // The contact is still listed, marked as taken back.
    const listed = await get(t, `/v1/contact-log?personId=${parent.personId}`, desk);
    expect(
      (listed.body.items as ContactLogEntry[]).find((e) => e.id === id)?.retractedAt,
    ).not.toBeNull();
    expect(
      (await post(t, `/v1/contact-log/${newId()}/retract`, desk, { reason: 'x' })).status,
    ).toBe(404);
  });

  it('SPK-SUPPORT-004: the database keeps the log append-only and whole', async () => {
    const logged = await logCall(desk);
    const id = logged.body.id as string;
    await expectPgError(
      t.db
        .updateTable('contact_log_entries')
        .set({ outcome: 'reached' })
        .where('id', '=', id)
        .execute(),
      '23001',
    );
    await expectPgError(
      t.db.deleteFrom('contact_log_entries').where('id', '=', id).execute(),
      '23001',
    );
    const row = {
      organization_id: t.organizationId,
      person_id: parent.personId,
      contacted_at: t.clock.now(),
      recorded_by_person_id: desk.personId,
      recorded_by: json({ kind: 'staff' }),
    };
    const retraction = {
      ...row,
      kind: 'retraction' as const,
      channel: null,
      corrects_id: id,
      reason: 'x',
    };
    await t.db
      .insertInto('contact_log_entries')
      .values({ ...retraction, id: newId() })
      .execute();
    // A second retraction of one entry.
    await expectPgError(
      t.db
        .insertInto('contact_log_entries')
        .values({ ...retraction, id: newId() })
        .execute(),
      '23505',
    );
    // A contact without a channel; a retraction without a reason; half a subject.
    await expectPgError(
      t.db
        .insertInto('contact_log_entries')
        .values({ ...row, id: newId(), kind: 'contact', channel: null })
        .execute(),
      '23514',
    );
    await expectPgError(
      t.db
        .insertInto('contact_log_entries')
        .values({ ...retraction, id: newId(), corrects_id: newId(), reason: null })
        .execute(),
      '23514',
    );
    await expectPgError(
      t.db
        .insertInto('contact_log_entries')
        .values({ ...row, id: newId(), channel: 'phone', subject_type: 'waitlist_offer' })
        .execute(),
      '23514',
    );
    // A person of another organization.
    await expectPgError(
      t.db
        .insertInto('contact_log_entries')
        .values({ ...row, id: newId(), channel: 'phone', organization_id: other.organizationId })
        .execute(),
      '23503',
    );
    // The child's own record is a person too: logging about a child's guardian names the adult.
    expect(childId).not.toBe(parent.personId);
  });

  it('SPK-SUPPORT-004: with the switch off nothing new is logged, what was logged stays readable, and an entry logged earlier can still be retracted (a correction is never gated)', async () => {
    const before = await logCall(desk);
    expect(before.status).toBe(201);
    const id = before.body.id as string;
    await t.disableCapability('contact_log');
    try {
      // Logging is a new commitment of the capability: refused, and nothing is written.
      const rowsBefore = await t.db.selectFrom('contact_log_entries').select('id').execute();
      const refused = await logCall(desk);
      expect(refused.status).toBe(403);
      expect(refused.body.details).toMatchObject({
        code: 'CAPABILITY_DISABLED',
        capability: 'contact_log',
      });
      expect(await t.db.selectFrom('contact_log_entries').select('id').execute()).toEqual(
        rowsBefore,
      );
      const read = await get(t, `/v1/contact-log?personId=${parent.personId}`, desk);
      expect(read.status).toBe(200);
      expect((read.body.items as ContactLogEntry[]).find((e) => e.id === id)?.retractedAt).toBe(
        null,
      );
      // The correction succeeds with the switch off, with its reason and its audit record.
      const retract = await post(t, `/v1/contact-log/${id}/retract`, desk, {
        reason: 'Logged on the wrong family',
      });
      expect(retract.status, JSON.stringify(retract.body)).toBe(200);
      expect(retract.body).toMatchObject({ id, retractedAt: t.clock.now().toISOString() });
      const rows = await t.db
        .selectFrom('contact_log_entries')
        .select(['kind', 'reason'])
        .where('corrects_id', '=', id)
        .execute();
      expect(rows).toEqual([{ kind: 'retraction', reason: 'Logged on the wrong family' }]);
      const audit = await t.db
        .selectFrom('audit_records')
        .select('reason')
        .where('action', '=', 'support.retract_contact')
        .where('target_id', '=', id)
        .execute();
      expect(audit).toEqual([{ reason: 'Logged on the wrong family' }]);
      const after = await get(t, `/v1/contact-log?personId=${parent.personId}`, desk);
      expect(
        (after.body.items as ContactLogEntry[]).find((e) => e.id === id)?.retractedAt,
      ).not.toBeNull();
      // Still nothing new while the switch is off.
      expect((await logCall(desk)).status).toBe(403);
    } finally {
      await t.enableCapability('contact_log');
    }
  });

  it('SPK-SUPPORT-004: the same request sent twice logs one call', async () => {
    const count = async () =>
      (
        await t.db
          .selectFrom('contact_log_entries')
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .executeTakeFirstOrThrow()
      ).n;
    const before = Number(await count());
    const idempotencyKey = key();
    const body = { personId: parent.personId, channel: 'phone', outcome: 'left_message' };
    const first = await post(t, '/v1/contact-log', desk, body, idempotencyKey);
    const replay = await post(t, '/v1/contact-log', desk, body, idempotencyKey);
    expect(first.status).toBe(201);
    expect(replay.body).toEqual(first.body);
    expect(Number(await count())).toBe(before + 1);
  });
});
