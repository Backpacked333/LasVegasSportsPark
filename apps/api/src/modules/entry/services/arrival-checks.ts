import { Inject, Injectable } from '@nestjs/common';
import type { ArrivalIssue, WaiverActivityRef } from '@sportspark/contracts';
import { CLOCK, type Clock, type Trx } from '../../../kernel';
import { POLICY_PORT, type PolicyPort } from '../../catalog';
import {
  ELIGIBILITY_PORT,
  FIXTURE_PORT,
  ROSTER_PORT,
  playerMayPlay,
  type EligibilityPort,
  type FixturePort,
  type RosterPort,
} from '../../competition';
import { ENROLLMENT_PORT, enrollmentAttendsSession, type EnrollmentPort } from '../../enrollment';
import { PERSON_DIRECTORY_PORT, personRecordIds, type PersonDirectoryPort } from '../../identity';
import type { EntryPolicy } from '../entry.policy';
import { FINANCIAL_STANDING_PORT, type FinancialStandingPort } from '../entry.ports';
import type { ResolvedActivity } from './activity-resolver';

export type ParticipationBasis =
  | { kind: 'enrollment'; enrollmentId: string; status: string }
  | { kind: 'session_booking'; bookingId: string; status: string }
  | { kind: 'event_commitment' }
  | { kind: 'roster_membership'; membershipId: string };

export interface ArrivalEvaluation {
  basis: ParticipationBasis | null;
  issues: ArrivalIssue[];
}

const issue = (
  code: ArrivalIssue['code'],
  severity: ArrivalIssue['severity'],
  message: string,
  nextAction: string,
  reference: ArrivalIssue['reference'] = null,
): ArrivalIssue => ({ code, severity, message, nextAction, reference });

/** The references a waiver override may have been recorded against for this activity. */
export function waiverActivities(activity: ResolvedActivity): WaiverActivityRef[] {
  const refs: WaiverActivityRef[] = [];
  if (activity.detail.type === 'session' && activity.detail.sessionId) {
    refs.push({ type: 'offering_session', id: activity.detail.sessionId });
  }
  const offeringId = activity.offeringId ?? activity.formsOfferingId;
  if (offeringId) refs.push({ type: 'offering', id: offeringId });
  if (activity.schedulingEventId) {
    refs.push({ type: 'scheduling_event', id: activity.schedulingEventId });
  }
  return refs;
}

/**
 * The days an enrollment with a day selection is registered for, as dates local to the facility
 * (SPK-SCHED-008), in session order: what staff read when the participant arrives on another day.
 */
export function registeredDays(
  activity: Pick<ResolvedActivity, 'timezone' | 'offeringSessionStarts'>,
  selectedSessionIds: readonly string[],
): string[] {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone: activity.timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
  const selected = new Set(selectedSessionIds);
  return (activity.offeringSessionStarts ?? [])
    .filter((s) => selected.has(s.sessionId))
    .sort((a, b) => a.start.getTime() - b.start.getTime() || (a.sessionId < b.sessionId ? -1 : 1))
    .map((s) => format.format(s.start));
}

export function hasBlocking(issues: readonly ArrivalIssue[]): boolean {
  return issues.some((i) => i.severity === 'blocking');
}

/**
 * Arrival checks for a session check-in (SPK-ENTRY-004). Every check produces an actionable issue
 * with a next action rather than a bare refusal:
 *   - participation basis (SPK-ENTRY-006): a confirmed enrollment or session booking from the
 *     enrollment module, a person commitment on the scheduling event, or an effective roster
 *     membership of the fixture's teams (competition). Nothing is ever created to make one exist.
 *     A pending one is `enrollment_not_confirmed`; none at all is `no_participation`. An
 *     enrollment is a basis only for the sessions it attends (SPK-PAY-014, proposed: every
 *     session, or the days chosen under a price tier; enrollment's `enrollmentAttendsSession`).
 *     A participant registered for other days of the offering is `not_registered_for_session`,
 *     blocking, with the days they are registered for; the check-in is held like any other
 *     blocked arrival (there is no override: the day is registered or booked first).
 *   - a player on a roster who may not play this game (a suspension, SPK-AT-013) is `may_not_play`,
 *     blocking: the rule the referee's match sheet shows, and like it without the reason (§4.14).
 *   - required forms: each required policy version needs an active acknowledgment (catalog
 *     POLICY_PORT); a missing one blocks (MISSING_ACKNOWLEDGMENT category, §4.10).
 *   - required waivers (SPK-REG-011, proposed): each waiver family the offering requires is
 *     judged current, lapsed or missing by the catalog; a missing or lapsed one is `waiver_missing`
 *     or `waiver_lapsed`, a warning or a block by the approved waiver rule. Not evaluated while
 *     the organization has not turned liability waivers on.
 *   - balance: read from finance's FINANCIAL_STANDING_PORT. An unrelated balance is informational
 *     unless the approved policy expressly requires blocking (DEC-056); a related one is a warning
 *     (the enrollment state already expresses payment); an unknown standing never blocks.
 *   - activity state, and whether the person has a recorded facility arrival (warning only).
 * All reads go through the caller's transaction.
 */
@Injectable()
export class ArrivalChecks {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ENROLLMENT_PORT) private readonly enrollments: EnrollmentPort,
    @Inject(POLICY_PORT) private readonly policies: PolicyPort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
    @Inject(ROSTER_PORT) private readonly rosters: RosterPort,
    @Inject(ELIGIBILITY_PORT) private readonly eligibility: EligibilityPort,
    @Inject(FINANCIAL_STANDING_PORT) private readonly finance: FinancialStandingPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
  ) {}

  async evaluate(
    trx: Trx,
    organizationId: string,
    personId: string,
    activity: ResolvedActivity,
    policy: EntryPolicy,
    onSite: boolean,
  ): Promise<ArrivalEvaluation> {
    const now = this.clock.now();
    const issues: ArrivalIssue[] = [];
    const basis =
      activity.detail.type === 'session'
        ? await this.sessionBasis(trx, organizationId, personId, activity, issues)
        : await this.eventBasis(trx, organizationId, personId, activity, issues);

    for (const formId of activity.requiredFormPolicyVersionIds) {
      const acknowledged = await this.policies.hasAcknowledgment(
        organizationId,
        personId,
        formId,
        trx,
      );
      if (!acknowledged) {
        // A required form is a policy version this activity's offering asks for (SPK-REG-009): it
        // is the activity's own, unlike a waiver family accepted once for every activity that
        // requires it (SPK-REG-011). The message names the form and the activity, so staff and
        // the family can tell the two apart (tour issue 4-1).
        const form = await this.policies.getPolicyVersion(organizationId, formId, trx);
        const activityName = activity.offeringName ?? activity.title;
        issues.push(
          issue(
            'missing_acknowledgment',
            'blocking',
            form
              ? `"${form.title}", a form ${activityName} requires, has not been signed for this participant.`
              : `A form ${activityName} requires has not been signed for this participant.`,
            'complete_acknowledgment',
            { type: 'policy_version', id: formId },
          ),
        );
      }
    }

    // SPK-REG-011 (proposed amendment PA-01): the offering's required waivers, judged by the
    // catalog rule. Nothing is returned while liability waivers are turned off. Whether a missing
    // or lapsed waiver warns or blocks is the approved waiver rule; a recorded override of a block
    // for this session or its offering makes it a warning.
    if (activity.requiredWaiverKeys.length > 0) {
      const waivers = await this.policies.waiverFindings(
        organizationId,
        {
          personIds: [personId],
          policyKeys: activity.requiredWaiverKeys,
          at: now,
          activities: waiverActivities(activity),
        },
        trx,
      );
      for (const finding of waivers) {
        const what = finding.status === 'missing' ? 'has not been accepted' : 'has lapsed';
        issues.push(
          issue(
            finding.status === 'missing' ? 'waiver_missing' : 'waiver_lapsed',
            finding.severity,
            finding.override
              ? `"${finding.title}" ${what} for this participant; staff recorded an override.`
              : `"${finding.title}" ${what} for this participant.`,
            'accept_waiver',
            finding.waiver.currentVersion
              ? { type: 'policy_version', id: finding.waiver.currentVersion.policyVersionId }
              : null,
          ),
        );
      }
    }

    const standing = await this.finance.standingOf(
      organizationId,
      personId,
      { offeringId: activity.offeringId, at: now },
      trx,
    );
    if (standing.status === 'outstanding') {
      if (standing.related) {
        issues.push(
          issue(
            'outstanding_balance',
            'warning',
            'An amount for this activity is outstanding.',
            'review_balance',
            standing.reference ? { type: 'obligation', id: standing.reference } : null,
          ),
        );
      } else {
        issues.push(
          issue(
            'outstanding_balance',
            policy.blockOnUnrelatedBalance ? 'blocking' : 'info',
            policy.blockOnUnrelatedBalance
              ? 'An unrelated balance is outstanding and the approved policy requires it to be settled first.'
              : 'An unrelated balance is outstanding; it does not block participation.',
            'review_balance',
            standing.reference ? { type: 'obligation', id: standing.reference } : null,
          ),
        );
      }
    } else if (standing.status === 'unknown') {
      issues.push(
        issue(
          'balance_unknown',
          'info',
          'The financial standing is not available; it does not block participation.',
          'none',
        ),
      );
    }

    if (activity.canceled) {
      issues.push(
        issue(
          'activity_canceled',
          'blocking',
          'This activity is canceled.',
          'choose_another_activity',
        ),
      );
    } else if (now.getTime() >= activity.end.getTime()) {
      issues.push(
        issue('activity_ended', 'warning', 'This activity has already ended.', 'confirm_activity'),
      );
    }
    if (!onSite) {
      issues.push(
        issue(
          'not_on_site',
          'warning',
          'No facility arrival is recorded for this person.',
          'record_arrival',
        ),
      );
    }
    return { basis, issues };
  }

  /**
   * The person's participation basis for the activity (confirmed or pending), or null when they
   * take no part in it. Used to scope what an assigned coach may act on (SPK-ENTRY-007, §4.14);
   * reads the same facts as `evaluate`, without forms, finance or whether a player may play (a
   * roster of a game is asked for person by person).
   */
  async participationBasis(
    trx: Trx,
    organizationId: string,
    personId: string,
    activity: ResolvedActivity,
  ): Promise<ParticipationBasis | null> {
    return activity.detail.type === 'session'
      ? this.sessionBasis(trx, organizationId, personId, activity, [])
      : this.eventBasis(trx, organizationId, personId, activity, null);
  }

  private async sessionBasis(
    trx: Trx,
    organizationId: string,
    personId: string,
    activity: ResolvedActivity,
    issues: ArrivalIssue[],
  ): Promise<ParticipationBasis | null> {
    const [summary] = await this.enrollments.participationsOf(
      organizationId,
      [personId],
      { from: activity.start, to: activity.end },
      trx,
    );
    const bookings = (summary?.sessionBookings ?? []).filter(
      (b) => b.sessionId === activity.detail.sessionId,
    );
    const ofOffering = (summary?.enrollments ?? []).filter(
      (e) => e.offeringId === activity.offeringId,
    );
    // SPK-PAY-014 (proposed amendment PA-03): an enrollment is a basis for the sessions it
    // attends. The rule is enrollment's (`enrollmentAttendsSession`: every session when no day
    // selection is stored), the same one the attendance list and the session's capacity use.
    const sessionId = activity.detail.sessionId;
    const enrollments = ofOffering.filter(
      (e) => !sessionId || enrollmentAttendsSession(e, sessionId),
    );
    const confirmedBooking = bookings.find((b) => b.status === 'confirmed');
    if (confirmedBooking) {
      return { kind: 'session_booking', bookingId: confirmedBooking.id, status: 'confirmed' };
    }
    const confirmedEnrollment = enrollments.find((e) => e.status === 'confirmed');
    if (confirmedEnrollment) {
      return { kind: 'enrollment', enrollmentId: confirmedEnrollment.id, status: 'confirmed' };
    }
    const pendingBooking = bookings.find((b) => b.status === 'pending');
    const pendingEnrollment = enrollments.find((e) => e.status === 'pending');
    const pending: ParticipationBasis | null = pendingBooking
      ? { kind: 'session_booking', bookingId: pendingBooking.id, status: 'pending' }
      : pendingEnrollment
        ? { kind: 'enrollment', enrollmentId: pendingEnrollment.id, status: 'pending' }
        : null;
    if (pending) {
      issues.push(
        issue(
          'enrollment_not_confirmed',
          'blocking',
          'The participation for this session is not confirmed yet.',
          'complete_payment_or_confirmation',
          pending.kind === 'session_booking'
            ? { type: 'session_booking', id: pending.bookingId }
            : pending.kind === 'enrollment'
              ? { type: 'enrollment', id: pending.enrollmentId }
              : null,
        ),
      );
      return pending;
    }
    const otherDays = ofOffering.find((e) => !enrollments.includes(e));
    if (otherDays) {
      // Registered for the offering, not for this session: not an expected arrival. Staff read
      // which days the participant is registered for; a place for today is registered or booked
      // like any other (no override exists, and none is added here).
      const days = registeredDays(activity, otherDays.selectedSessionIds ?? []);
      issues.push(
        issue(
          'not_registered_for_session',
          'blocking',
          days.length > 0
            ? `Not registered for today. This participant is registered for ${days.join(', ')}.`
            : 'Not registered for today. This participant is registered for other days of this activity.',
          'register_or_book',
          { type: 'enrollment', id: otherDays.id },
        ),
      );
      return null;
    }
    issues.push(
      issue(
        'no_participation',
        'blocking',
        'This person has no enrollment or booking for this session.',
        'register_or_book',
      ),
    );
    return null;
  }

  private async eventBasis(
    trx: Trx,
    organizationId: string,
    personId: string,
    activity: ResolvedActivity,
    issues: ArrivalIssue[] | null,
  ): Promise<ParticipationBasis | null> {
    // SPK-IAM-007: a commitment or a roster row keeps the id of a person merged into this one.
    const ids = (await personRecordIds(this.people, organizationId, [personId], trx))(personId);
    if (activity.personCommitments.some((id) => ids.includes(id))) {
      return { kind: 'event_commitment' };
    }
    if (activity.fixtureId) {
      const fixture = await this.fixtures.findFixture(organizationId, activity.fixtureId, trx);
      const entries = fixture ? [fixture.homeEntryId, fixture.awayEntryId] : [];
      for (const entryId of entries) {
        if (!entryId) continue;
        const roster = await this.rosters.effectiveRoster(
          organizationId,
          entryId,
          activity.start,
          trx,
        );
        const member = roster.find((m) => ids.includes(m.personId));
        if (!member) continue;
        const basis = { kind: 'roster_membership' as const, membershipId: member.membershipId };
        if (!issues) return basis;
        const { reasons } = await this.eligibility.evaluatePlayer(
          organizationId,
          entryId,
          personId,
          activity.start,
          {
            membershipStatus: member.status,
            existingMembership: true,
            fixtureId: activity.fixtureId,
            timezone: activity.timezone,
          },
          trx,
        );
        if (!playerMayPlay(reasons)) {
          issues.push(
            issue(
              'may_not_play',
              'blocking',
              'This player may not play this game. The league office can tell them why.',
              'ask_league_office',
            ),
          );
        }
        return basis;
      }
    }
    issues?.push(
      issue(
        'no_participation',
        'blocking',
        'This person is not committed to this event or on a roster playing in it.',
        'verify_participation',
      ),
    );
    return null;
  }
}
