import { json } from '@sportspark/db';
import { sql } from 'kysely';
import { snapshotActor, type PersonalDataMap } from '../../kernel';

const TOLD = `exists (select 1 from notification_recipients r
  where r.organization_id = t.organization_id and r.notification_id = t.id
    and r.person_id = any ($1))`;
const TOLD_ONLY_THEM = `${TOLD} and not exists (select 1 from notification_recipients r
  where r.organization_id = t.organization_id and r.notification_id = t.id
    and not (r.person_id = any ($1)))`;
const ABOUT_THEM = `exists (select 1 from notification_recipients r
  where r.organization_id = t.organization_id and r.notification_id = t.id
    and (r.person_id = any ($1) or r.subject_person_ids && $1))`;

/**
 * §4.14: messages, notices, calendar links and devices. What was written to or by the person goes;
 * a notice that also went to others stays for them, without the person's name.
 */
export const communicationsPersonalData: PersonalDataMap = {
  module: 'communications',
  text: {
    calendar_entries: ['title'],
    calendar_feeds: ['label', 'scope', 'revocation_reason'],
    communication_merge_follow_ups: ['survivor_preferences', 'conflicts'],
    communication_preference_imports: ['content', 'outcome'],
    delivery_attempts: ['provider_response', 'error'],
    notification_acknowledgments: ['note'],
    notification_events: ['details_before', 'details_after', 'reason'],
    notification_recipients: ['basis_detail', 'revocation_reason'],
    notifications: ['title', 'body', 'details_before', 'details_after'],
    push_devices: ['revoked_reason'],
    push_receipts: ['problem'],
    scheduled_messages: [
      'edited_title',
      'edited_body',
      'confirmed_title',
      'confirmed_body',
      'skip_reason',
      'cancel_reason',
    ],
    thread_message_withdrawals: ['reason'],
    thread_messages: ['body'],
  },
  records: [
    {
      table: 'notifications',
      about: TOLD_ONLY_THEM,
      erase: ['title', 'body', 'details_before', 'details_after'],
      copy: {
        title: 'Notices sent',
        columns: { sentAt: 't.dispatched_at', title: 't.title', body: 't.body' },
        // Whatever was sent to them, also when others got it too; nothing that was never sent.
        rows: `t.dispatched_at is not null and ${TOLD}`,
      },
    },
    {
      table: 'notifications',
      about: ABOUT_THEM,
      redact: ['title', 'body', 'details_before', 'details_after'],
    },
    {
      table: 'delivery_attempts',
      about: `exists (select 1 from notification_recipients r
        where r.organization_id = t.organization_id and r.id = t.recipient_id
          and r.person_id = any ($1))`,
      erase: ['provider_response', 'error'],
    },
    {
      // The same notice to somebody else: a failed delivery is on Today under the notice's title,
      // which may name them.
      table: 'delivery_attempts',
      about: `exists (select 1 from notification_recipients r
        where r.organization_id = t.organization_id and r.notification_id = t.notification_id
          and (r.person_id = any ($1) or r.subject_person_ids && $1))`,
      redact: ['provider_response', 'error'],
    },
    {
      table: 'thread_messages',
      about: `t.author_person_id = any ($1)
        or exists (select 1 from message_threads m
          where m.organization_id = t.organization_id and m.id = t.thread_id
            and (m.customer_person_id = any ($1) or m.subject_person_id = any ($1)))`,
      erase: ['body'],
      copy: {
        title: 'Messages with coaches',
        person: `(select m.subject_person_id from message_threads m
          where m.organization_id = t.organization_id and m.id = t.thread_id)`,
        columns: {
          sentAt: 't.created_at',
          sentByThem: 't.author_person_id = any ($1)',
          body: 't.body',
        },
        // Only their own conversations: another parent of the same child writes in confidence.
        rows: `t.author_person_id = any ($1)
          or exists (select 1 from message_threads m
            where m.organization_id = t.organization_id and m.id = t.thread_id
              and (m.customer_person_id = any ($1)
                or (m.customer_person_id = any ($3) and m.subject_person_id = any ($1))))`,
      },
    },
    {
      table: 'communication_preference_imports',
      about: `t.person_id = any ($1)`,
      erase: ['content', 'outcome'],
    },
    {
      table: 'calendar_feeds',
      about: `t.person_id = any ($1)`,
      erase: ['label', 'scope'],
    },
  ],
  end: async (trx, scope) => {
    const people = [...scope.personIds];
    // Nothing more is sent: queued deliveries end here, whichever way they were to go.
    await trx
      .updateTable('delivery_attempts')
      .set((eb) => ({
        status: 'failed',
        failed_at: scope.at,
        failure_code: 'RECIPIENT_REVOKED',
        locked_until: null,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('status', '=', 'queued')
      .where('recipient_id', 'in', (eb) =>
        eb
          .selectFrom('notification_recipients')
          .select('id')
          .where('organization_id', '=', scope.organizationId)
          .where('person_id', 'in', people),
      )
      .execute();
    // Which address each notice went to: a digest or nothing, so it is emptied here and not
    // replaced by a word (the check of migration 1015 refuses anything else).
    await trx
      .updateTable('delivery_attempts')
      .set({ address_hash: null })
      .where('organization_id', '=', scope.organizationId)
      .where('address_hash', 'is not', null)
      .where('recipient_id', 'in', (eb) =>
        eb
          .selectFrom('notification_recipients')
          .select('id')
          .where('organization_id', '=', scope.organizationId)
          .where('person_id', 'in', people),
      )
      .execute();
    await trx
      .updateTable('notification_recipients')
      .set((eb) => ({
        status: 'revoked',
        revoked_at: scope.at,
        revocation_reason: 'The record was deleted on request.',
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('person_id', 'in', people)
      .where('status', 'in', ['pending', 'authorized'])
      .execute();
    await trx
      .updateTable('push_devices')
      .set((eb) => ({
        status: 'revoked',
        token: null,
        // The old token itself is gone; its hash only has to stay unique and point at nothing.
        token_hash: sql<string>`encode(sha256(convert_to('erased:' || id::text, 'UTF8')), 'hex')`,
        token_hint: '----',
        app_version: null,
        revoked_at: eb.fn.coalesce('revoked_at', sql<Date>`${scope.at}::timestamptz`),
        revoked_reason: 'The record was deleted on request.',
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where((eb) =>
        eb.or([
          eb('person_id', 'in', people),
          ...(scope.accountIds.length > 0 ? [eb('account_id', 'in', [...scope.accountIds])] : []),
        ]),
      )
      .execute();
    await trx
      .updateTable('calendar_feeds')
      .set((eb) => ({
        revoked_at: scope.at,
        revoked_by: json(snapshotActor(scope.actor)),
        revocation_reason: 'The record was deleted on request.',
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('person_id', 'in', people)
      .where('revoked_at', 'is', null)
      .execute();
  },
};
