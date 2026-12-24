import { json } from '@sportspark/db';
import { snapshotActor, type PersonalDataMap } from '../../kernel';

/**
 * §4.14: what the desk keeps about people. When somebody came and left, and who a child was handed
 * to, stay as records without the words beside them.
 */
export const entryPersonalData: PersonalDataMap = {
  module: 'entry',
  text: {
    attendance_observations: ['correction_reason'],
    device_commands: ['last_error'],
    expected_absences: ['correction_reason'],
    occupancy_snapshots: ['reconciliation_note'],
    offline_sync_batches: ['results'],
    passes: ['revoked_reason'],
    release_records: [
      'collector_description',
      'authority_basis',
      'denial_reason',
      'restriction_notes',
      'escalation_notes',
      'manual_procedure_reference',
    ],
    session_checkins: ['issues', 'withdrawn_reason'],
    visits: ['visitor_description', 'void_reason'],
  },
  records: [
    {
      table: 'visits',
      about: `t.person_id = any ($1)`,
      erase: ['visitor_description', 'void_reason'],
      copy: {
        title: 'Visits',
        person: 't.person_id',
        columns: { arrivedAt: 't.arrived_at', leftAt: 't.departed_at', status: 't.status' },
      },
    },
    {
      table: 'release_records',
      about: `t.child_person_id = any ($1) or t.collector_person_id = any ($1)`,
      erase: ['collector_description', 'restriction_notes', 'escalation_notes'],
      redact: ['authority_basis', 'denial_reason', 'manual_procedure_reference'],
      copy: {
        title: 'Pickups',
        person: 't.child_person_id',
        columns: { decidedAt: 't.decided_at', outcome: 't.outcome' },
      },
    },
    {
      table: 'session_checkins',
      about: `t.person_id = any ($1)`,
      redact: ['issues', 'withdrawn_reason'],
    },
    {
      table: 'expected_absences',
      about: `t.person_id = any ($1)`,
      erase: ['correction_reason'],
    },
    {
      table: 'attendance_observations',
      about: `t.person_id = any ($1)`,
      erase: ['correction_reason'],
    },
  ],
  blockers: async (trx, scope) => {
    const inside = await trx
      .selectFrom('visits')
      .select('person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('person_id', 'in', [...scope.personIds])
      .where('status', '=', 'on_site')
      .execute();
    return inside.map((r) => ({
      code: 'ON_SITE',
      text: 'Checked in and not checked out. Check them out first.',
      personId: r.person_id,
    }));
  },
  end: async (trx, scope) => {
    await trx
      .updateTable('passes')
      .set((eb) => ({
        status: 'revoked',
        revoked_at: scope.at,
        revoked_by: json(snapshotActor(scope.actor)),
        revoked_reason: 'The record was deleted on request.',
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('holder_person_id', 'in', [...scope.personIds])
      .where('status', '=', 'active')
      .execute();
  },
};
