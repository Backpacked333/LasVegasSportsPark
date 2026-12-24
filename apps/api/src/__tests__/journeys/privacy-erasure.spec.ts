import {
  newId,
  systemPrincipal,
  type PersonErased,
  type PrivacyRequestDetail,
} from '@sportspark/contracts';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodeMailSenderWorker } from '../../modules/communications/services/code-mail-sender';
import { DeliveryWorker } from '../../modules/communications/services/delivery-worker';
import {
  composeAndDispatch,
  fakeProviders,
} from '../../modules/communications/testing/communications-fixtures';
import { createTeamEntryFixture, addRosterMemberFixture } from '../../modules/competition';
import { createSeasonFixture } from '../../modules/competition';
import { FakePaymentTokens } from '../../modules/finance';
import {
  basketFor,
  ledgerTotals,
  offering,
  quoteFor,
} from '../../modules/finance/__tests__/support';
import {
  authHeaderForAccount,
  createAccountFixture,
  createPersonFixture,
} from '../../modules/identity';
import type { TestApp } from '../../testing';
import { adult, drain, get, journeyApp, key, ok, post, staff, type Actor } from './support';

/**
 * §4.14, §4.7: a family asks in the app for their account to be deleted; the general manager
 * reviews it, a system administrator carries it out. On the assembled application, over HTTP, with
 * made-up people. Afterwards every text and JSON column of the database is searched for them.
 */
const PARENT = { givenName: 'Quillan', familyName: "O'Threlkeld" };
const CHILD = { givenName: 'Zéphine', familyName: "O'Threlkeld" };
const EMAIL = 'quillan.othrelkeld@example.test';
const PHONE = '+17025550187';
/** Everything that would give one of them away, as somebody might have typed it. */
const TRACES = [
  'Threlkeld',
  'Zéphine',
  'quillan.othrelkeld',
  '5550187',
  '555-0187',
  '2017-04-09',
  '1984-02-19',
  // What they wrote themselves, and what was written about them.
  'blue inhaler',
  'late on Friday',
  'Reach me at',
  'no longer plays',
];
/** Kept on purpose, for as long as the request says: signed waivers and incident reports. */
const KEPT = ['acknowledgments', 'incidents'];

type Row = Record<string, unknown>;

/** Every text, JSON and date column of every table, with the rows in which a trace is left. */
async function tracesLeft(t: TestApp, traces: readonly string[]): Promise<string[]> {
  const { rows: columns } = await sql<{ table: string; column: string }>`
    select c.relname as "table", a.attname as "column"
      from pg_attribute a join pg_class c on c.oid = a.attrelid and c.relkind = 'r'
     where c.relnamespace = (select relnamespace from pg_class where oid = 'organizations'::regclass)
       and a.attnum > 0 and not a.attisdropped
       and format_type(a.atttypid, a.atttypmod) in ('text', 'jsonb', 'text[]', 'date', 'json')
     order by 1, 2`.execute(t.db);
  expect(columns.length).toBeGreaterThan(1000);
  const found: string[] = [];
  const byTable = new Map<string, string[]>();
  for (const c of columns) byTable.set(c.table, [...(byTable.get(c.table) ?? []), c.column]);
  for (const [table, names] of byTable) {
    const { rows } = await sql<Row>`
      select ${sql.join(
        names.map(
          (n) =>
            sql`count(*) filter (where ${sql.join(
              traces.map((x) => sql`position(lower(${x}) in lower(${sql.ref(n)}::text)) > 0`),
              sql` or `,
            )}) as ${sql.ref(n)}`,
        ),
      )} from ${sql.table(table)}`.execute(t.db);
    for (const n of names) {
      if (Number(rows[0]?.[n]) > 0) found.push(`${table}.${n}`);
    }
  }
  return found;
}
const outsideTheKept = (found: string[]) => found.filter((f) => !KEPT.includes(f.split('.')[0]!));

describe('a family asks for their account to be deleted (assembled application)', () => {
  let t: TestApp;
  let desk: Actor;
  let manager: Actor;
  let admin: Actor;
  let finance: Actor;
  let support: Actor;
  let parent: Actor;
  let child: string;

  beforeAll(async () => {
    t = await journeyApp({
      clockStart: '2026-11-02T15:00:00Z',
      capabilities: ['coach_messaging', 'contact_log', 'care_note_flags', 'liability_waivers'],
    });
    desk = await staff(t, ['front_desk']);
    manager = await staff(t, ['general_manager']);
    admin = await staff(t, ['system_administrator']);
    finance = await staff(t, ['finance_operator']);
    support = await staff(t, ['support_operator']);
  });
  afterAll(async () => {
    await t?.close();
  });

  const openCards = async (queue: string) =>
    (
      await t.db
        .selectFrom('operational_exceptions')
        .select(['category', 'title', 'status', 'owner_queue'])
        .where('category', 'like', 'identity.privacy%')
        .where('owner_queue', '=', queue)
        .execute()
    ).map((r) => ({ category: r.category, title: r.title, status: r.status }));

  const deliveriesWithAnAddress = async () =>
    (
      await t.db
        .selectFrom('delivery_attempts as d')
        .innerJoin('notification_recipients as r', 'r.id', 'd.recipient_id')
        .select('d.id')
        .where('r.person_id', '=', parent.personId)
        .where('d.address_hash', 'is not', null)
        .execute()
    ).length;

  it('§4.14: they use the application like any family does, and leave their names all over it', async () => {
    // The desk adds the parent and emails the code for their record.
    const created = await ok<{ id: string }>(
      post(t, '/v1/people', desk.header, {
        kind: 'adult',
        ...PARENT,
        dateOfBirth: '1984-02-19',
        contactPoints: [
          { kind: 'email', value: EMAIL, isPrimary: true, verified: true },
          { kind: 'phone', value: PHONE, isPrimary: true },
        ],
        reason: "Quillan O'Threlkeld showed a card at the desk",
      }),
      201,
    );
    await ok(
      post(t, `/v1/people/${created.id}/claims`, desk.header, {
        kind: 'self',
        emailCode: true,
      }),
      201,
    );
    const account = await createAccountFixture(t, { personId: created.id });
    parent = {
      personId: created.id,
      accountId: account.id,
      header: await authHeaderForAccount(t, account.id),
    };
    await t.app.get(CodeMailSenderWorker).runOnce();

    // The parent adds the child, writes a care note and turns on what the app offers.
    const kid = await ok<{ id: string }>(
      post(t, '/v1/people', parent.header, { kind: 'child', ...CHILD, dateOfBirth: '2017-04-09' }),
      201,
    );
    child = kid.id;
    await ok(
      post(t, '/v1/relationships', parent.header, {
        actorPersonId: parent.personId,
        subjectPersonId: child,
        kind: 'guardian',
        permissions: ['view', 'register', 'pay', 'receive_messages', 'complete_forms', 'collect'],
      }),
      201,
    );
    await ok(
      post(t, `/v1/people/${child}/care-notes`, parent.header, {
        kind: 'care_instruction',
        body: 'Zéphine carries a blue inhaler',
      }),
      201,
    );
    await ok(post(t, '/v1/households', parent.header, { name: "The O'Threlkeld family" }), 201);
    await ok(
      post(t, '/v1/me/push-devices', parent.header, {
        platform: 'ios',
        token: `ExponentPushToken[${newId()}]`,
      }),
      201,
    );
    await ok(
      post(t, '/v1/me/calendar-feeds', parent.header, {
        label: "Zéphine's calendar",
        subjectPersonIds: [child],
      }),
      201,
    );
    // A second parent is invited and never answers.
    await ok(
      post(t, '/v1/invitations', parent.header, {
        recipientContact: { kind: 'email', value: 'aunt.somebody@example.test' },
        scope: { type: 'person', personId: child },
        relationshipKind: 'caregiver',
        requestedPermissions: ['collect'],
      }),
      201,
    );

    // A class: signed waiver, payment, notices. Then it is cancelled and the money goes back.
    const klass = await offering(t, { basePriceMinor: 20_000 });
    const { basketId } = await basketFor(t, parent, [klass], {
      hold: false,
      participants: [child],
    });
    const quote = await quoteFor(t, parent, basketId);
    const checkout = await ok<{ payment: { id: string } }>(
      post(t, '/v1/registration-checkouts', parent.header, {
        quoteId: quote.id,
        payment: { method: 'provider', paymentMethodToken: FakePaymentTokens.succeed },
      }),
      201,
    );
    await drain(t);
    const enrolled = await ok<{ items: { id: string; revision: number }[] }>(
      get(t, `/v1/enrollments?participantPersonId=${child}`, parent.header),
    );

    // A team with a coach who writes to the family, and an injury.
    const coach = await adult(t);
    const season = await createSeasonFixture(t, {});
    const team = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: coach.personId,
      teamName: 'Desert Foxes',
    });
    await addRosterMemberFixture(t, { teamEntryId: team.teamEntryId, personId: child });
    const thread = await ok<{ id: string }>(
      post(t, '/v1/message-threads', parent.header, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: team.teamEntryId,
        subjectPersonId: child,
      }),
    );
    await ok(
      post(t, `/v1/message-threads/${thread.id}/messages`, parent.header, {
        body: 'Zéphine will be late on Friday. Call me at (702) 555-0187.',
      }),
      201,
    );
    await ok(
      post(t, `/v1/message-threads/${thread.id}/messages`, coach.header, {
        body: 'No problem. See you and Zéphine there.',
      }),
      201,
    );
    await ok(
      post(t, '/v1/incidents', manager.header, {
        kind: 'injury',
        seasonId: season.seasonId,
        teamEntryId: team.teamEntryId,
        subjectPersonId: child,
        severity: 'medium',
        summary: "Zéphine O'Threlkeld hurt an ankle",
        narrative: 'Rolled the ankle on the stairs.',
      }),
      201,
    );

    // Staff write to the family alone, and once to the family and the coach together.
    for (const personIds of [[parent.personId], [parent.personId, coach.personId]]) {
      const notice = await ok<{ id: string; revision: number }>(
        post(t, '/v1/notifications', manager.header, {
          kind: 'staff_broadcast',
          category: 'operational',
          audience: { personIds },
          title: 'Zéphine left a jacket here',
          body: "Mr O'Threlkeld, please pick up Zéphine's jacket at the desk.",
        }),
        201,
      );
      await ok(
        post(t, `/v1/notifications/${notice.id}/send`, manager.header, {
          expectedRevision: notice.revision,
        }),
      );
    }

    // Somebody else paid for the child: their receipt names the child it is not addressed by.
    await composeAndDispatch(t.app, systemPrincipal(t.organizationId, 'test'), {
      kind: 'payment_attention',
      audience: { subjectPersonIds: [coach.personId] },
      protected: true,
      title: 'Your payment was received',
      body: 'The front desk received your cash payment of $20.00 for Camp (Zéphine).',
      detailsAfter: { nothingToPay: true, aboutPersonIds: [child] },
    });

    // A question to the front desk, with staff notes that repeat who it is.
    const question = await ok<{ id: string }>(
      post(t, '/v1/me/support-requests', parent.header, {
        category: 'payment',
        title: 'Refund for Zéphine',
        description: `We are moving to another town. Reach me at ${EMAIL}.`,
        subjectPersonId: child,
      }),
      201,
    );
    await ok(
      post(t, `/v1/cases/${question.id}/notes`, support.header, {
        body: "Called 702-555-0187, spoke to Mr O'Threlkeld (O'Threlkeld, Quillan)",
      }),
      201,
    );
    await ok(
      post(t, '/v1/contact-log', support.header, { personId: parent.personId, outcome: 'reached' }),
      201,
    );
    const enrollment = enrolled.items[0]!;
    await ok(
      post(t, `/v1/enrollments/${enrollment.id}/cancel`, manager.header, {
        expectedRevision: enrollment.revision,
        reason: 'Zéphine is moving to another town',
        acceptedConsequence: { kind: 'review_required', amountMinor: null, currency: 'USD' },
      }),
    );
    await ok(
      post(t, `/v1/payments/${checkout.payment.id}/refunds`, finance.header, {
        amountMinor: 20_000,
        reason: "The O'Threlkeld family moves away",
      }),
      201,
    );
    await drain(t);
    await t.app.get(CodeMailSenderWorker).runOnce();
    // The notices really go out by email: the deliveries hold which address they went to.
    await t.app.get(DeliveryWorker).runOnce();
    expect(await deliveriesWithAnAddress()).toBeGreaterThan(0);

    const everywhere = new Set((await tracesLeft(t, TRACES)).map((f) => f.split('.')[0]));
    // The search finds them: it can tell when they are gone.
    for (const table of [
      'audit_records',
      'calendar_feeds',
      'case_events',
      'cases',
      'contact_points',
      'enrollments',
      'households',
      'idempotency_keys',
      'identity_code_mails',
      'incidents',
      'notifications',
      'person_care_notes',
      'persons',
      'refund_attempts',
      'thread_messages',
    ]) {
      expect(everywhere, table).toContain(table);
    }
  }, 120_000);

  it('§4.14: they ask in the app; the general manager gets an item; the deletion waits until what is open is settled; then it is carried out and nothing is left of their names', async () => {
    // Somebody else with the same first name, who stays.
    const namesake = await createPersonFixture(t, {
      kind: 'adult',
      givenName: 'Quillan',
      familyName: 'Marsh',
    });

    // The app says beforehand what goes, what is kept, and until when it is answered.
    const before = await ok<{ options: Row; requests: Row[] }>(
      get(t, '/v1/me/privacy-requests', parent.header),
    );
    expect(before).toEqual({
      requests: [],
      options: {
        answeredWithinDays: 30,
        paymentsKeptYears: 7,
        formsKeptUntilAge: 21,
        children: [{ personId: child, name: "Zéphine O'Threlkeld", deletedWithAccount: true }],
      },
    });
    const asked = await ok<{ id: string; revision: number }>(
      post(t, '/v1/me/privacy-requests', parent.header, {
        kind: 'delete',
        note: 'Zéphine no longer plays. We are moving to another town.',
      }),
      201,
    );
    expect(asked).toMatchObject({ status: 'received', dueAt: '2026-12-02T15:00:00.000Z' });
    expect(await openCards('general_manager')).toEqual([
      {
        category: 'identity.privacy_request',
        title: 'Somebody asked us to delete their data',
        status: 'open',
      },
    ]);

    // The manager reviews it. What is still open is listed, and the person is not erased yet.
    const started = await ok<PrivacyRequestDetail>(
      post(t, `/v1/privacy-requests/${asked.id}/start`, manager.header, {
        expectedRevision: asked.revision,
      }),
    );
    expect(started.blockers.map((b) => b.code).sort()).toEqual([
      'CASE_OPEN',
      'ON_A_TEAM',
      'REFUND_TO_DECIDE',
    ]);
    expect(await openCards('system_administrator')).toEqual([
      expect.objectContaining({ category: 'identity.privacy_erasure_due', status: 'open' }),
    ]);
    const erase = (who: Actor, revision: number, idempotencyKey = key()) =>
      post(
        t,
        `/v1/privacy-requests/${asked.id}/erase`,
        who.header,
        { expectedRevision: revision, reason: "Reviewed: Quillan O'Threlkeld confirmed by phone" },
        idempotencyKey,
      );
    const tooEarly = await erase(admin, started.revision);
    expect(tooEarly.status).toBe(409);
    expect(tooEarly.body.details).toMatchObject({ code: 'ERASURE_BLOCKED' });
    // A manager reviews; only a system administrator carries it out.
    expect((await erase(manager, started.revision)).status).toBe(404);

    const mine = await ok<{ items: { id: string }[] }>(get(t, '/v1/me/cases', parent.header));
    const open = await ok<{ revision: number }>(
      get(t, `/v1/cases/${mine.items[0]!.id}`, support.header),
    );
    await ok(
      post(t, `/v1/cases/${mine.items[0]!.id}/transition`, support.header, {
        event: 'resolve',
        expectedRevision: open.revision,
        resolution: { kind: 'no_action_needed', summary: 'Zéphine got the refund' },
      }),
    );
    const place = await t.db
      .selectFrom('roster_memberships')
      .select('team_entry_id')
      .where('person_id', '=', child)
      .executeTakeFirstOrThrow();
    await ok(
      post(t, `/v1/team-entries/${place.team_entry_id}/roster`, manager.header, {
        changes: [{ action: 'remove', personId: child, reason: 'Zéphine left the team' }],
        reason: 'Zéphine left the team',
      }),
    );
    // SPK-REG-010: finance says that the canceled place is settled while the family can be reached.
    const followUp = await t.db
      .selectFrom('operational_exceptions')
      .select(['id', 'revision'])
      .where('category', '=', 'enrollment.cancellation_consequence_pending')
      .where('status', '=', 'open')
      .executeTakeFirstOrThrow();
    await ok(
      post(t, `/v1/exceptions/${followUp.id}/resolve`, finance.header, {
        expectedRevision: followUp.revision,
        reason: 'The whole amount went back to the card',
      }),
    );
    expect(
      (await ok<PrivacyRequestDetail>(get(t, `/v1/privacy-requests/${asked.id}`, manager.header)))
        .blockers,
    ).toEqual([]);
    await drain(t);

    const money = {
      ledger: await ledgerTotals(t),
      payments: await t.db
        .selectFrom('payment_attempts')
        .select(['id', 'status', 'amount_minor', 'payer_person_id'])
        .orderBy('id')
        .execute(),
      refunds: await t.db
        .selectFrom('refund_attempts')
        .select(['id', 'status', 'amount_minor'])
        .orderBy('id')
        .execute(),
      entries: await t.db
        .selectFrom('journal_entries')
        .select(['id', 'account_code', 'debit_minor', 'credit_minor', 'person_id'])
        .orderBy('id')
        .execute(),
    };

    const once = key();
    const erased = await ok<PersonErased>(erase(admin, started.revision, once));
    expect(erased.request).toMatchObject({
      status: 'completed',
      paymentsKeptUntil: '2033-11-02',
      formsKeptUntil: '2038-04-09',
      requestedBy: { personId: parent.personId, name: 'Removed person' },
      note: '[removed]',
    });
    expect(erased.signIns).toHaveLength(1);
    expect(erased.confirmation).toBe('queued');
    // §4.9: the same command again says it was done; the sign-in was shown once and is kept nowhere.
    const again = await erase(admin, started.revision, once);
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('IDEMPOTENCY_SECRET_WITHHELD');

    // The one email that says it is done reaches the address they had, then forgets it.
    fakeProviders(t.app).email.reset();
    await t.app.get(CodeMailSenderWorker).runOnce();
    const mail = fakeProviders(t.app).email.sent.filter((m) => m.address === EMAIL);
    expect(mail).toHaveLength(1);
    expect(mail[0]!.body).toContain('November 2, 2033');
    expect(mail[0]!.body).toContain('April 9, 2038');
    await drain(t);
    await t.app.get(CodeMailSenderWorker).runOnce();

    expect(outsideTheKept(await tracesLeft(t, TRACES))).toEqual([]);
    // §4.14: nor does a delivery say, not even as a digest, which address it went to.
    expect(await deliveriesWithAnAddress()).toBe(0);
    // The kept records are still there, and point at a person who is called "Removed person".
    const kept = await t.db
      .selectFrom('acknowledgments')
      .select('subject_person_id')
      .where('subject_person_id', '=', child)
      .execute();
    expect(kept.length).toBeGreaterThan(0);
    expect(
      await t.db
        .selectFrom('persons')
        .select(['given_name', 'family_name', 'status', 'date_of_birth'])
        .where('id', 'in', [child, parent.personId])
        .execute(),
    ).toEqual(
      [child, parent.personId].map(() => ({
        given_name: 'Removed',
        family_name: 'person',
        status: 'inactive',
        date_of_birth: null,
      })),
    );
    // SPK-PAY-010: money is untouched, line by line.
    expect({
      ledger: await ledgerTotals(t),
      payments: await t.db
        .selectFrom('payment_attempts')
        .select(['id', 'status', 'amount_minor', 'payer_person_id'])
        .orderBy('id')
        .execute(),
      refunds: await t.db
        .selectFrom('refund_attempts')
        .select(['id', 'status', 'amount_minor'])
        .orderBy('id')
        .execute(),
      entries: await t.db
        .selectFrom('journal_entries')
        .select(['id', 'account_code', 'debit_minor', 'credit_minor', 'person_id'])
        .orderBy('id')
        .execute(),
    }).toEqual(money);
    // A notice that also went to somebody else stays for them, without the name.
    expect(
      (
        await t.db
          .selectFrom('notifications')
          .select(['title', 'body'])
          .where('kind', '=', 'staff_broadcast')
          .orderBy('id')
          .execute()
      ).map((n) => n.title),
    ).toEqual(['[removed]', '[removed] left a jacket here']);
    // Somebody else keeps their name.
    expect(
      await t.db
        .selectFrom('persons')
        .select(['given_name', 'family_name'])
        .where('id', '=', namesake)
        .executeTakeFirstOrThrow(),
    ).toEqual({ given_name: 'Quillan', family_name: 'Marsh' });

    // The old sign-in opens nothing any more, and staff do not find the family by name.
    expect((await get(t, '/v1/me/cases', parent.header)).status).toBe(401);
    const search = await ok<{ items: Row[] }>(
      get(t, `/v1/people?query=${encodeURIComponent('Removed person')}`, desk.header),
    );
    expect(search.items).toEqual([]);
    // SPK-COMP-005: the team they played in still opens with its past players, and calls the player
    // what the record says.
    const roster = await ok<unknown>(
      get(t, `/v1/team-entries/${place.team_entry_id}/roster?includeHistory=true`, manager.header),
    );
    expect(JSON.stringify(roster)).toContain('Removed');
    expect(JSON.stringify(roster)).not.toContain('Unknown');
    // Both items are settled.
    expect((await openCards('general_manager')).map((c) => c.status)).toEqual(['resolved']);
    expect((await openCards('system_administrator')).map((c) => c.status)).toEqual(['resolved']);
    // What was done stays on record, without a name.
    const record = await t.db
      .selectFrom('audit_records')
      .select(['reason', 'details'])
      .where('action', '=', 'identity.erase_person')
      .executeTakeFirstOrThrow();
    expect(record.reason).toBe('Reviewed: [removed] confirmed by phone');
  }, 120_000);

  it('§4.7: afterwards the append-only tables refuse a change as before', async () => {
    for (const change of [
      sql`update audit_records set reason = '[removed]'`,
      sql`update thread_messages set body = '[removed]'`,
      sql`delete from audit_records`,
    ]) {
      await expect(change.execute(t.db)).rejects.toThrow(/append-only|cannot/);
    }
  });
});
