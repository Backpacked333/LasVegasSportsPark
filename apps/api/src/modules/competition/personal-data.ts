import type { PersonalDataMap } from '../../kernel';

/**
 * §4.14: what the competition module keeps about people. Results, standings and minutes stay and
 * point at a person record without a name. An injury or incident report is evidence and is kept as
 * it was written (`incidents`).
 */
export const competitionPersonalData: PersonalDataMap = {
  module: 'competition',
  text: {
    appeals: ['grounds', 'evidence_refs', 'decision_reason'],
    availability_requests: ['message'],
    availability_responses: ['note'],
    disciplinary_decisions: ['basis', 'details', 'overturn_reason'],
    disputes: ['reason', 'evidence_refs', 'decision_reason'],
    fixture_game_logs: ['events'],
    fixtures: ['notes', 'venue'],
    join_requests: ['message', 'decision_note'],
    result_reminders: ['message'],
    result_revisions: ['details', 'return_reason', 'reason'],
    roster_memberships: ['eligibility_snapshot', 'removal_reason'],
    season_player_profiles: ['note'],
    solver_runs: ['specification_snapshot', 'proposal', 'completeness_report', 'explanation'],
    standings_projections: ['rows', 'tiebreak_explanations'],
    suspensions: ['basis', 'completion_criteria', 'overturn_reason'],
    team_entries: ['approval_note', 'rejection_reason', 'withdrawal_reason', 'eligibility_reasons'],
    team_entry_place_offers: ['note', 'resolution_reason'],
    team_invitations: ['recipient_contact_value', 'message', 'revocation_reason'],
    team_roles: ['ended_reason'],
    teams: ['name'],
  },
  records: [
    {
      table: 'roster_memberships',
      about: `t.person_id = any ($1)`,
      erase: ['eligibility_snapshot', 'removal_reason'],
      copy: {
        title: 'Teams',
        person: 't.person_id',
        columns: {
          team: `(select x.name from team_entries e join teams x on x.id = e.team_id
                   where e.id = t.team_entry_id)`,
          status: 't.status',
          jerseyNumber: 't.jersey_number',
          from: 't.effective_from',
          to: 't.effective_to',
        },
      },
    },
    { table: 'season_player_profiles', about: `t.person_id = any ($1)`, erase: ['note'] },
    { table: 'availability_responses', about: `t.person_id = any ($1)`, erase: ['note'] },
    {
      table: 'join_requests',
      about: `t.person_id = any ($1) or t.requested_by_person_id = any ($1)`,
      erase: ['message', 'decision_note'],
    },
    {
      table: 'team_invitations',
      about: `t.recipient_person_id = any ($1) or t.accepted_by_person_id = any ($1)`,
      erase: ['recipient_contact_value', 'message'],
    },
    {
      table: 'appeals',
      about: `t.subject_person_id = any ($1)`,
      redact: ['grounds', 'decision_reason'],
    },
    {
      table: 'disciplinary_decisions',
      about: `t.subject_person_id = any ($1)`,
      redact: ['basis', 'details', 'overturn_reason'],
    },
    {
      table: 'suspensions',
      about: `t.subject_person_id = any ($1)`,
      redact: ['basis', 'completion_criteria', 'overturn_reason'],
    },
  ],
  blockers: async (trx, scope) => {
    const live = await trx
      .selectFrom('roster_memberships as r')
      .innerJoin('team_entries as e', 'e.id', 'r.team_entry_id')
      .innerJoin('seasons as s', 's.id', 'e.season_id')
      .select('r.person_id')
      .distinct()
      .where('r.organization_id', '=', scope.organizationId)
      .where('r.person_id', 'in', [...scope.personIds])
      .where('r.status', 'in', ['invited', 'requested', 'active', 'guest', 'substitute'])
      .where('e.status', 'in', ['applied', 'waiting', 'approved'])
      .where('s.status', 'not in', ['completed', 'archived'])
      .execute();
    const roles = await trx
      .selectFrom('team_roles as r')
      .innerJoin('team_entries as e', 'e.id', 'r.team_entry_id')
      .innerJoin('seasons as s', 's.id', 'e.season_id')
      .select('r.person_id')
      .distinct()
      .where('r.organization_id', '=', scope.organizationId)
      .where('r.person_id', 'in', [...scope.personIds])
      .where('s.status', 'not in', ['completed', 'archived'])
      .where((eb) => eb.or([eb('r.effective_to', 'is', null), eb('r.effective_to', '>', scope.at)]))
      .execute();
    return [
      ...live.map((r) => ({
        code: 'ON_A_TEAM',
        text: "Still on a team's roster this season. Take them off the roster first.",
        personId: r.person_id,
      })),
      ...roles.map((r) => ({
        code: 'TEAM_ROLE',
        text: 'Still captain or manager of a team this season. Give the team to someone else first.',
        personId: r.person_id,
      })),
    ];
  },
};
