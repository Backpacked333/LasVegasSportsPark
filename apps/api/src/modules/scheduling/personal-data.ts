import type { PersonalDataMap } from '../../kernel';

/** §4.14: the schedule names people only where somebody typed a name into a title or a reason. */
export const schedulingPersonalData: PersonalDataMap = {
  module: 'scheduling',
  text: {
    closures: ['reason', 'impact', 'resolution', 'withdrawal_reason'],
    draft_changes: ['proposed'],
    event_series: ['title', 'exceptions', 'commitments'],
    events: ['title', 'cancel_reason', 'commitments'],
    publications: ['summary'],
    slot_holds: ['purpose', 'end_reason'],
  },
};
