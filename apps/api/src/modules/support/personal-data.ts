import type { PersonalDataMap } from '../../kernel';

/** §4.14: support cases, the contact log and the timeline. A case keeps its dates and outcome. */
export const supportPersonalData: PersonalDataMap = {
  module: 'support',
  text: {
    case_actions: ['input', 'error', 'note'],
    case_events: ['body', 'details'],
    cases: ['title', 'description', 'related_records', 'resolution_summary'],
    contact_log_entries: ['reason'],
    timeline_references: ['summary'],
  },
  records: [
    {
      table: 'cases',
      about: `t.subject_person_id = any ($1) or t.opened_by_person_id = any ($1)`,
      erase: ['title', 'description', 'resolution_summary'],
      copy: {
        title: 'Questions to the desk',
        columns: {
          openedAt: 't.created_at',
          title: 't.title',
          description: 't.description',
          status: 't.status',
        },
      },
    },
    {
      table: 'case_events',
      about: `exists (select 1 from cases c where c.organization_id = t.organization_id
        and c.id = t.case_id
        and (c.subject_person_id = any ($1) or c.opened_by_person_id = any ($1)))`,
      erase: ['body', 'details'],
    },
    {
      table: 'case_actions',
      about: `exists (select 1 from cases c where c.organization_id = t.organization_id
        and c.id = t.case_id
        and (c.subject_person_id = any ($1) or c.opened_by_person_id = any ($1)))`,
      erase: ['input', 'error', 'note'],
    },
    { table: 'contact_log_entries', about: `t.person_id = any ($1)`, erase: ['reason'] },
    { table: 'timeline_references', about: `t.person_id = any ($1)`, erase: ['summary'] },
  ],
  blockers: async (trx, scope) => {
    const open = await trx
      .selectFrom('cases')
      .select('subject_person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('subject_person_id', 'in', [...scope.personIds])
      .where('status', 'in', ['open', 'waiting_customer', 'waiting_internal'])
      .execute();
    return open.map((r) => ({
      code: 'CASE_OPEN',
      text: 'A support case is still open. Resolve it first.',
      personId: r.subject_person_id,
    }));
  },
};
