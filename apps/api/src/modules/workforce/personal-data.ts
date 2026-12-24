import type { PersonalDataMap } from '../../kernel';

/** §4.14: what staffing keeps about people. Fees stay as payment records; notes and reasons go. */
export const workforcePersonalData: PersonalDataMap = {
  module: 'workforce',
  text: {
    assignments: ['target_title', 'decline_reason', 'withdrawn_reason'],
    availability: ['note', 'withdrawn_reason'],
    fee_adjustments: ['reason'],
    fee_export_batches: ['note', 'lines'],
    fee_submissions: ['note', 'rejection_reason'],
    qualifications: ['evidence_reference', 'status_reason'],
  },
  records: [
    { table: 'availability', about: `t.person_id = any ($1)`, erase: ['note', 'withdrawn_reason'] },
    {
      table: 'assignments',
      about: `t.person_id = any ($1)`,
      redact: ['decline_reason', 'withdrawn_reason'],
      copy: {
        title: 'Work assignments',
        columns: { what: 't.target_title', starts: 't.scheduled_start', status: 't.status' },
      },
    },
    {
      table: 'fee_submissions',
      about: `t.person_id = any ($1)`,
      redact: ['note', 'rejection_reason'],
    },
    {
      table: 'qualifications',
      about: `t.person_id = any ($1)`,
      erase: ['evidence_reference', 'status_reason'],
    },
  ],
};
