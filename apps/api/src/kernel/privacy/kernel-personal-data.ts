import type { PersonalDataMap } from './personal-data.registry';

/** What the shared tables keep about people: stored answers, events, exceptions and the audit record. */
export const KERNEL_PERSONAL_DATA: PersonalDataMap = {
  module: 'kernel',
  text: {
    audit_records: ['reason', 'details'],
    idempotency_keys: ['response_body'],
    inbox_events: ['payload', 'last_error'],
    job_attempts: ['error'],
    operational_exceptions: ['title', 'details', 'resolution'],
    operations: ['input', 'result', 'error'],
    outbox_events: ['payload', 'last_error'],
  },
  records: [
    {
      // Answers kept for a short while, in case a command is sent again.
      table: 'idempotency_keys',
      about: `t.scope_key in (select 'account:' || a.id::text from unnest($2) as a(id))
              or exists (select 1 from unnest($1) as x(id)
                         where position(x.id::text in t.response_body::text) > 0)`,
      erase: ['response_body'],
    },
    {
      // An answer can be about them without their id, so a first or last name goes from the others.
      table: 'idempotency_keys',
      about: 'true',
      redact: ['response_body'],
    },
  ],
  // Who did what, and when, stays. The words beside it lose the person's name.
  linked: [
    { table: 'audit_records', column: 'target_id', redact: ['reason', 'details'] },
    { table: 'outbox_events', column: 'aggregate_id', redact: ['payload', 'last_error'] },
    {
      table: 'operational_exceptions',
      column: 'affected_id',
      redact: ['title', 'details', 'resolution'],
    },
  ],
};
