import { sql } from 'kysely';
import type { PersonalDataMap } from '../../kernel';

/**
 * §4.14: what registrations, bookings and coaching keep about people. The registration itself (what
 * was booked, when, for how much) stays with the payment records; notes and answers go.
 */
export const enrollmentPersonalData: PersonalDataMap = {
  module: 'enrollment',
  text: {
    allocations: ['release_reason'],
    applications: ['eligibility_result', 'override', 'notes', 'decision_reason'],
    assessments: ['comments', 'staff_note', 'review_note', 'withdrawn_reason', 'correction_reason'],
    basket_lines: ['eligibility_result', 'outcome_reason'],
    baskets: ['release_reason'],
    booking_roster_invitations: ['recipient_contact_value', 'message', 'revocation_reason'],
    booking_roster_members: ['invited_contact_value', 'removal_reason'],
    bookings: [
      'access_conditions',
      'host_responsibilities',
      'staffing',
      'decision_reason',
      'end_reason',
    ],
    desk_reservations: ['close_reason'],
    enrollments: ['eligibility_result', 'cancellation_reason'],
    holds: ['release_reason'],
    makeup_entitlements: ['origin_reference', 'reason', 'revoked_reason'],
    membership_suspensions: ['reason', 'ended_reason'],
    package_entitlements: ['revoked_reason'],
    package_redemptions: ['reason'],
    placement_requests: [
      'availability',
      'declared_level',
      'position_preferences',
      'notes',
      'proposal_reasons',
      'decision_reasons',
      'release_reason',
    ],
    progression_recommendations: ['eligibility_snapshot', 'suitability', 'withdrawn_reason'],
    session_bookings: ['eligibility_result', 'cancel_reason'],
    trial_participations: ['cancel_reason', 'follow_up'],
    uniform_handover_events: ['reason'],
    uniform_orders: ['cancel_reason'],
    waitlist_entries: ['preferences', 'removal_reason'],
  },
  records: [
    {
      table: 'enrollments',
      about: `t.participant_person_id = any ($1)`,
      erase: ['eligibility_result', 'cancellation_reason'],
      copy: {
        title: 'Registrations',
        person: 't.participant_person_id',
        columns: {
          activity: '(select o.name from offerings o where o.id = t.offering_id)',
          status: 't.status',
          registeredAt: 't.created_at',
          canceledAt: 't.canceled_at',
        },
      },
    },
    {
      table: 'applications',
      about: `t.participant_person_id = any ($1)`,
      erase: ['eligibility_result', 'notes', 'decision_reason'],
    },
    {
      table: 'basket_lines',
      about: `t.participant_person_id = any ($1)`,
      erase: ['eligibility_result', 'outcome_reason'],
    },
    {
      table: 'allocations',
      about: `exists (select 1 from enrollments e where e.organization_id = t.organization_id
                and e.id = t.enrollment_id and e.participant_person_id = any ($1))
              or exists (select 1 from session_bookings b where b.organization_id = t.organization_id
                and b.id = t.session_booking_id and b.participant_person_id = any ($1))
              or exists (select 1 from placement_requests p where p.organization_id = t.organization_id
                and p.id = t.placement_request_id and p.participant_person_id = any ($1))`,
      erase: ['release_reason'],
    },
    {
      table: 'uniform_handover_events',
      about: `exists (select 1 from uniform_orders o where o.organization_id = t.organization_id
                and o.id = t.uniform_order_id and o.participant_person_id = any ($1))`,
      erase: ['reason'],
    },
    {
      table: 'placement_requests',
      about: `t.participant_person_id = any ($1)`,
      erase: [
        'availability',
        'declared_level',
        'position_preferences',
        'notes',
        'proposal_reasons',
        'decision_reasons',
      ],
    },
    {
      table: 'waitlist_entries',
      about: `t.participant_person_id = any ($1)`,
      erase: ['preferences', 'removal_reason'],
    },
    {
      table: 'session_bookings',
      about: `t.participant_person_id = any ($1)`,
      erase: ['eligibility_result', 'cancel_reason'],
      copy: {
        title: 'Booked sessions',
        person: 't.participant_person_id',
        columns: { starts: 't.scheduled_start', ends: 't.scheduled_end', status: 't.status' },
      },
    },
    {
      table: 'trial_participations',
      about: `t.participant_person_id = any ($1)`,
      erase: ['cancel_reason', 'follow_up'],
    },
    {
      table: 'assessments',
      about: `t.participant_person_id = any ($1)`,
      erase: ['comments', 'staff_note', 'review_note', 'withdrawn_reason', 'correction_reason'],
      copy: {
        title: 'Coaching notes',
        person: 't.participant_person_id',
        columns: { date: 't.observed_on', skill: 't.skill_area_key', comments: 't.comments' },
        // SPK-YOUTH-005: a family reads feedback once it was reviewed and shared, and the
        // correction instead of what it corrected.
        rows: `t.participant_person_id = any ($1) and t.status = 'published'
          and not exists (select 1 from assessments c where c.organization_id = t.organization_id
            and c.corrects_assessment_id = t.id and c.status = 'published')`,
      },
    },
    {
      table: 'progression_recommendations',
      about: `t.participant_person_id = any ($1)`,
      erase: ['eligibility_snapshot', 'suitability', 'withdrawn_reason'],
    },
    {
      table: 'membership_suspensions',
      about: `t.participant_person_id = any ($1)`,
      erase: ['reason', 'ended_reason'],
    },
    {
      table: 'booking_roster_invitations',
      about: `t.recipient_person_id = any ($1) or t.accepted_by_person_id = any ($1)
              or t.accepted_for_person_id = any ($1)`,
      erase: ['recipient_contact_value', 'message'],
    },
    {
      table: 'booking_roster_members',
      about: `t.person_id = any ($1)`,
      erase: ['invited_contact_value', 'removal_reason'],
    },
    {
      table: 'bookings',
      about: `t.booker_person_id = any ($1)`,
      copy: {
        title: 'Rentals',
        columns: { starts: 't.first_start', ends: 't.last_end', status: 't.status' },
      },
    },
  ],
  blockers: async (trx, scope) => {
    const people = [...scope.personIds];
    const enrolled = await trx
      .selectFrom('enrollments')
      .select('participant_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('participant_person_id', 'in', people)
      .where('status', 'in', ['pending', 'confirmed'])
      .execute();
    const waiting = await trx
      .selectFrom('waitlist_entries')
      .select('participant_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('participant_person_id', 'in', people)
      .where('status', 'in', ['waiting', 'offered'])
      .execute();
    const applied = await trx
      .selectFrom('applications')
      .select('participant_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('participant_person_id', 'in', people)
      .where('status', 'in', ['submitted', 'awaiting_review'])
      .execute();
    const sessions = await trx
      .selectFrom('session_bookings')
      .select('participant_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('participant_person_id', 'in', people)
      .where('status', 'in', ['pending', 'confirmed'])
      .where('scheduled_end', '>', scope.at)
      .execute();
    const rentals = await trx
      .selectFrom('bookings')
      .select('booker_person_id as person_id')
      .distinct()
      .where('organization_id', '=', scope.organizationId)
      .where('booker_person_id', 'in', people)
      .where('status', 'in', ['requested', 'held', 'awaiting_staff', 'confirmed'])
      .execute();
    // SPK-REG-010: afterwards nobody knows whom to give the money back to, or how to reach them.
    const unsettled = await trx
      .selectFrom('operational_exceptions as follow_up')
      .innerJoin('enrollments as e', (join) =>
        join
          .onRef('e.organization_id', '=', 'follow_up.organization_id')
          .on(sql<string>`e.id::text`, '=', sql.ref('follow_up.affected_id')),
      )
      .select(['e.participant_person_id', 'e.payer_person_id'])
      .where('follow_up.organization_id', '=', scope.organizationId)
      .where('follow_up.category', 'in', [
        'enrollment.cancellation_consequence_pending',
        'enrollment.transfer_consequence_pending',
      ])
      .where('follow_up.status', 'in', ['open', 'acknowledged'])
      .where((eb) =>
        eb.or([eb('e.participant_person_id', 'in', people), eb('e.payer_person_id', 'in', people)]),
      )
      .execute();
    const say = (rows: { person_id: string }[], code: string, text: string) =>
      rows.map((r) => ({ code, text, personId: r.person_id }));
    return [
      ...say(
        enrolled,
        'REGISTERED',
        'Still registered for something. Cancel or complete it first.',
      ),
      ...say(waiting, 'ON_A_WAITLIST', 'Still on a waitlist. Take them off it first.'),
      ...say(
        applied,
        'APPLICATION_OPEN',
        'An application is waiting for an answer. Answer it first.',
      ),
      ...say(sessions, 'SESSION_BOOKED', 'A session is booked ahead. Cancel it first.'),
      ...say(
        rentals,
        'RENTAL_BOOKED',
        'A rental is booked or asked for. Cancel or finish it first.',
      ),
      ...say(
        [
          ...new Set(
            unsettled.map((u) =>
              people.includes(u.participant_person_id)
                ? u.participant_person_id
                : u.payer_person_id,
            ),
          ),
        ].flatMap((person_id) => (person_id ? [{ person_id }] : [])),
        'REFUND_TO_DECIDE',
        'What goes back for a canceled or changed place is not decided yet. Finance settles it on Today first.',
      ),
    ];
  },
};
