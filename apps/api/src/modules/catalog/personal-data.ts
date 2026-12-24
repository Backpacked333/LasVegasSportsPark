import type { PersonalDataMap } from '../../kernel';

/**
 * §4.14: what the catalog keeps about people. A signed waiver is evidence and is kept as it was
 * signed (`acknowledgments`); the published programme texts are the facility's own words.
 */
export const catalogPersonalData: PersonalDataMap = {
  module: 'catalog',
  text: {
    approvals: ['reason', 'details'],
    offering_sessions: ['cancel_reason'],
    waiver_overrides: ['reason'],
  },
  records: [
    {
      table: 'acknowledgments',
      about: `t.subject_person_id = any ($1) or t.signed_by_person_id = any ($1)`,
      copy: {
        title: 'Signed waivers',
        person: 't.subject_person_id',
        columns: {
          signedAt: 't.signed_at',
          status: 't.status',
          signedForThemselves: 't.subject_person_id = t.signed_by_person_id',
          evidence: 't.evidence',
        },
      },
    },
    { table: 'waiver_overrides', about: `t.person_id = any ($1)`, erase: ['reason'] },
  ],
};
