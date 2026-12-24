import type { PersonalDataMap } from '../../kernel';

/** §4.14: questions to the assistant, its answers and its suggestions. */
export const automationPersonalData: PersonalDataMap = {
  module: 'automation',
  text: {
    assistant_requests: [
      'prompt',
      'attachments',
      'context_references',
      'response_text',
      'evidence',
      'missing_evidence',
      'error',
    ],
    recommendation_apply_settlements: ['evidence', 'reason'],
    recommendations: [
      'title',
      'summary',
      'payload',
      'command',
      'evidence',
      'missing_evidence',
      'review_reason',
      'last_apply_error',
    ],
    tool_invocations: ['arguments', 'error_message', 'result_refs'],
  },
  records: [
    {
      table: 'assistant_requests',
      about: `t.requester_person_id = any ($1)`,
      erase: ['prompt', 'attachments', 'context_references', 'response_text'],
    },
  ],
};
