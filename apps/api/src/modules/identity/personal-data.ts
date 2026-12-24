import type { PersonalDataMap } from '../../kernel';

/**
 * §4.14: what identity keeps about people. Names, contact details, birth dates, households and
 * sign-ins are removed by `PrivacyErasureService` itself; this is the text beside them.
 */
export const identityPersonalData: PersonalDataMap = {
  module: 'identity',
  text: {
    access_grant_suspensions: ['reason'],
    access_grants: ['revocation_reason', 'suspension_reason'],
    access_review_decisions: ['note', 'details'],
    access_reviews: ['reason', 'parties', 'evidence', 'outcome'],
    accounts: ['disabled_reason'],
    claims: ['recipient_contact_value', 'revocation_reason'],
    duplicate_candidates: ['decision'],
    household_memberships: ['label'],
    households: ['name'],
    identity_code_mails: ['recipient_email', 'subject', 'body', 'failure'],
    invitations: ['recipient_contact_value', 'revocation_reason', 'decline_reason'],
    person_care_notes: ['body', 'retired_reason'],
    person_merges: ['moved', 'reason'],
    privacy_requests: ['note', 'answer'],
    relationships: ['ended_reason'],
    staff_access_reviews: ['notes'],
    staff_invitations: ['recipient_email', 'revocation_reason'],
    staff_memberships: ['ended_reason'],
  },
  records: [
    {
      table: 'persons',
      about: `t.id = any ($1)`,
      copy: {
        title: 'Your details',
        columns: {
          givenName: 't.given_name',
          familyName: 't.family_name',
          dateOfBirth: 't.date_of_birth',
          since: 't.created_at',
        },
      },
    },
    {
      table: 'contact_points',
      about: `t.person_id = any ($1)`,
      copy: {
        title: 'Email addresses and phone numbers',
        person: 't.person_id',
        columns: { kind: 't.kind', value: 't.value', verifiedAt: 't.verified_at' },
      },
    },
    {
      // Deleted by `PrivacyErasureService`, like the contact details above.
      table: 'person_emergency_contacts',
      about: `t.person_id = any ($1)`,
      copy: {
        title: 'Emergency contacts',
        person: 't.person_id',
        columns: { name: 't.name', relationship: 't.relationship', phone: 't.phone' },
      },
    },
    {
      table: 'person_care_notes',
      about: `t.person_id = any ($1)`,
      erase: ['body', 'retired_reason'],
      copy: {
        title: 'Care notes',
        person: 't.person_id',
        columns: {
          kind: 't.kind',
          body: 't.body',
          recordedAt: 't.created_at',
          status: 't.status',
        },
      },
    },
    {
      table: 'account_agreements',
      about: `t.account_id = any ($2) or t.person_id = any ($1)`,
      copy: {
        title: 'What you agreed to',
        columns: { document: 't.document', version: 't.version', acceptedAt: 't.accepted_at' },
      },
    },
    {
      table: 'access_reviews',
      about: `t.subject_person_id = any ($1)`,
      erase: ['reason', 'evidence'],
      redact: ['parties', 'outcome'],
    },
    {
      table: 'access_review_decisions',
      about: `exists (select 1 from access_reviews v where v.organization_id = t.organization_id
        and v.id = t.review_id and v.subject_person_id = any ($1))`,
      erase: ['note'],
      redact: ['details'],
    },
    {
      table: 'access_grants',
      about: `t.actor_person_id = any ($1) or t.subject_person_id = any ($1)`,
      redact: ['revocation_reason', 'suspension_reason'],
    },
    {
      table: 'relationships',
      about: `t.actor_person_id = any ($1) or t.subject_person_id = any ($1)`,
      redact: ['ended_reason'],
    },
    {
      table: 'claims',
      about: `t.subject_person_id = any ($1) or t.accepted_by_person_id = any ($1)`,
      erase: ['recipient_contact_value', 'revocation_reason'],
    },
    {
      table: 'invitations',
      about: `t.recipient_person_id = any ($1) or t.accepted_by_person_id = any ($1)
        or t.scope_person_id = any ($1)`,
      erase: ['recipient_contact_value', 'revocation_reason', 'decline_reason'],
    },
    {
      table: 'identity_code_mails',
      about: `t.requested_by ->> 'personId' in (select x.id::text from unnest($1) as x(id))
        or exists (select 1 from claims c where c.id = t.reference_id
          and c.subject_person_id = any ($1))
        or exists (select 1 from invitations i where i.id = t.reference_id
          and (i.recipient_person_id = any ($1) or i.scope_person_id = any ($1)))`,
      redact: ['recipient_email', 'subject', 'body', 'failure'],
    },
    {
      table: 'person_merges',
      about: `t.survivor_person_id = any ($1) or t.merged_person_id = any ($1)`,
      erase: ['moved', 'reason'],
    },
    {
      table: 'privacy_requests',
      // A request about one child is made by the parent and names the child only here.
      about: `t.requested_by_person_id = any ($1) or t.requested_by_account_id = any ($2)
        or exists (select 1 from privacy_request_subjects s
          where s.organization_id = t.organization_id and s.request_id = t.id
            and s.person_id = any ($1))`,
      erase: ['note'],
      redact: ['answer'],
    },
  ],
};
