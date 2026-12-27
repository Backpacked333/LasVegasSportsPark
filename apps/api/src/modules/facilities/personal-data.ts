import type { PersonalDataMap } from '../../kernel';

/** §4.14: maintenance and restriction notes are about places; a name typed into one is removed. */
export const facilitiesPersonalData: PersonalDataMap = {
  module: 'facilities',
  text: {
    inspections: ['notes'],
    maintenance_tasks: ['issue', 'evidence', 'resolution'],
    restriction_checklist_items: ['label', 'completion_note'],
    restrictions: ['reason', 'release_reason', 'withdrawal_reason'],
  },
};
