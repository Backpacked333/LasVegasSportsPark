import type { PersonalDataMap } from '../../kernel';

/** §4.14: a report that was run keeps its figures; a name in its rows is removed. */
export const reportingPersonalData: PersonalDataMap = {
  module: 'reporting',
  text: {
    cost_inputs: ['description', 'withdrawn_reason'],
    exports: ['revoke_reason'],
    report_runs: ['parameters', 'result'],
  },
};
