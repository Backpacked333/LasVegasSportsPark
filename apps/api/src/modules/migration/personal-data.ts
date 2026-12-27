import type { PersonalDataMap } from '../../kernel';

/**
 * §4.14: rows brought over from the old system. The id in the old system stays, so a later import
 * does not create the person again; what the old system said about them goes.
 */
export const migrationPersonalData: PersonalDataMap = {
  module: 'migration',
  text: {
    authority_assignments: ['reason', 'end_reason'],
    external_mappings: ['provenance'],
    import_batches: ['validation_summary', 'review_reason', 'abort_reason'],
    import_exceptions: ['reasons', 'resolution', 'decision_reason'],
    import_rows: ['payload', 'reasons'],
    reconciliation_approvals: ['reason'],
    reconciliation_discrepancies: ['expected', 'actual', 'details'],
    reconciliation_reports: ['levels'],
  },
  records: [
    {
      table: 'import_rows',
      about: `exists (select 1 from external_mappings m where m.organization_id = t.organization_id
        and m.id = t.mapping_id and m.person_id = any ($1))`,
      erase: ['payload', 'reasons'],
    },
  ],
};
