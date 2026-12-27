import { Injectable } from '@nestjs/common';
import {
  StaffRole,
  type NextAction,
  type NextActionVerb,
  type Principal,
} from '@sportspark/contracts';
import {
  AuthorizationService,
  ExceptionActions,
  type ActionDefinition,
  type OperationalExceptionRow,
} from '../../../kernel';
import { CommunicationsActions } from '../../communications';
import { CompetitionActions, InjuryActions, MatchActions } from '../../competition';
import { EntryActions } from '../../entry';
import { FacilitiesActions } from '../../facilities';
import { FinanceActions } from '../../finance';
import { IdentityActions } from '../../identity';
import { SchedulingActions } from '../../scheduling';
import { WorkforceActions } from '../../workforce';
import { SupportActions } from '../support.actions';

export type ExceptionRow = OperationalExceptionRow;

export interface Candidate {
  definition: ActionDefinition;
  label: string;
  method: 'GET' | 'POST';
  href: string | null;
  facilityId: string | null;
  /** Default: `view` for GET, `open` for POST (the owning module's command). */
  verb?: NextActionVerb;
}

/**
 * SPK-UX-006 "next permitted action": each candidate names the owning module's action and is
 * kept only when the viewer's principal is authorized for it right now, so the feed never offers
 * an action the viewer would be refused. Support only points at the owning module's command; it
 * never performs it on the viewer's behalf.
 */
@Injectable()
export class NextActions {
  constructor(private readonly authorization: AuthorizationService) {}

  async permitted(principal: Principal, candidates: readonly Candidate[]): Promise<NextAction[]> {
    const out: NextAction[] = [];
    if (!principal.organizationId) return out;
    for (const c of candidates) {
      const decision = await this.authorization.decide(principal, c.definition, {
        type: 'next_action',
        organizationId: principal.organizationId,
        facilityId: c.facilityId,
      });
      if (decision.allowed) {
        out.push({
          action: c.definition.id,
          verb: c.verb ?? (c.method === 'GET' ? 'view' : 'open'),
          label: c.label,
          method: c.method,
          href: c.href,
        });
      }
    }
    return out;
  }

  /** The domain action that addresses an exception's underlying problem, by category. */
  domainCandidates(row: ExceptionRow): Candidate[] {
    const facilityId = row.facility_id;
    const details = (row.details ?? {}) as Record<string, unknown>;
    const affectedId = row.affected_id;
    switch (row.category) {
      case 'finance.unknown_payment_outcome':
      case 'finance.payment_evidence_conflict':
        return row.affected_type === 'payment_attempt' && affectedId
          ? [
              {
                definition: FinanceActions.reconcilePayment,
                label: 'Reconcile the payment with the provider',
                method: 'POST',
                href: `/v1/payments/${affectedId}/reconcile`,
                facilityId,
              },
            ]
          : [];
      case 'finance.fulfillment_incomplete':
        return row.affected_type === 'checkout' && affectedId
          ? [
              {
                definition: FinanceActions.recoverCheckout,
                label: 'Recover or compensate the checkout',
                method: 'POST',
                href: `/v1/registration-checkouts/${affectedId}/recover`,
                facilityId,
              },
            ]
          : [];
      case 'workforce.uncovered_assignment':
        return [
          {
            definition: WorkforceActions.proposeAssignment,
            label: 'Find and offer a replacement',
            method: 'POST',
            href:
              typeof details['replacementsHref'] === 'string' ? details['replacementsHref'] : null,
            facilityId,
          },
        ];
      case 'communications.delivery_failed':
        return typeof details['notificationId'] === 'string'
          ? [
              {
                definition: CommunicationsActions.readNotification,
                label: 'Review the delivery attempts',
                method: 'GET',
                href: `/v1/notifications/${details['notificationId']}/deliveries`,
                facilityId,
              },
            ]
          : [];
      // SPK-RESULT-005: a dispute is decided on its game's disputes; a replay is added from the game.
      case 'competition.dispute_open':
      case 'competition.replay_to_schedule': {
        const fixtureId = typeof details['fixtureId'] === 'string' ? details['fixtureId'] : null;
        if (!fixtureId) return [];
        return row.category === 'competition.dispute_open'
          ? [
              {
                definition: MatchActions.reviewDispute,
                label: 'Open the dispute',
                method: 'GET',
                href: `/v1/fixtures/${fixtureId}/disputes`,
                facilityId,
              },
            ]
          : [
              {
                definition: MatchActions.reviewDispute,
                label: 'Open the game',
                method: 'GET',
                href: `/v1/fixtures/${fixtureId}`,
                facilityId,
              },
            ];
      }
      // SPK-IAM-005: somebody disputes who may act for a child; the item closes with the decision.
      case 'identity.access_review_opened':
        return row.affected_type === 'access_review' && affectedId
          ? [
              {
                definition: IdentityActions.readAccessReview,
                label: 'Open the dispute',
                method: 'GET',
                href: `/v1/access-reviews/${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // SPK-ENTRY-007: a child is still here; the item closes when their release is recorded.
      case 'entry.child_still_on_site':
        return [
          {
            definition: EntryActions.recordRelease,
            label: 'Record who collected the child',
            method: 'POST',
            href: '/v1/releases',
            facilityId,
          },
        ];
      // SPK-DISC-001: the front desk phones the family; the item closes with an answered call.
      case 'competition.incident_family_contact':
        return row.affected_type === 'incident' && affectedId
          ? [
              {
                definition: InjuryActions.readInjuryNotices,
                label: 'Phone the family',
                method: 'GET',
                href: `/v1/injury-notices/${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // SPK-UX-006: people a notice that should not wait cannot reach; the list has who and, for a
      // reader who may see it, their phone number.
      case 'communications.recipients_not_reachable':
        return row.affected_type === 'notification' && affectedId
          ? [
              {
                definition: CommunicationsActions.readNotification,
                label: 'See who to call',
                method: 'GET',
                href: `/v1/notifications/${affectedId}/not-seen`,
                facilityId,
              },
            ]
          : [];
      // R4-COMMS-AUTOMATION-07 / §4.11 / §5.11: an essential notice whose hand-off has an unknown
      // outcome is the front desk's to reconcile with what the provider or family confirmed;
      // the attempts list is where they establish it. Never a blind resend (§4.12).
      case 'communications.delivery_unknown': {
        const out: Candidate[] = [];
        if (row.affected_type === 'delivery_attempt' && affectedId) {
          out.push({
            definition: CommunicationsActions.reconcileDelivery,
            label: 'Record what the provider or family confirmed',
            method: 'POST',
            href: `/v1/delivery-attempts/${affectedId}/reconcile`,
            facilityId,
          });
        }
        if (typeof details['notificationId'] === 'string') {
          out.push({
            definition: CommunicationsActions.readNotification,
            label: 'Review the delivery attempts',
            method: 'GET',
            href: `/v1/notifications/${details['notificationId']}/deliveries`,
            facilityId,
          });
        }
        return out;
      }
      // §4.14: a request to delete or copy data is answered on its own page; carrying a reviewed
      // deletion out is the system administrator's.
      case 'identity.privacy_request':
      case 'identity.privacy_erasure_due':
        return row.affected_type === 'privacy_request' && affectedId
          ? [
              {
                definition: IdentityActions.handlePrivacyRequest,
                label: 'Open the request',
                method: 'GET',
                href: `/v1/privacy-requests/${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // SPK-SUPPORT-002: a customer's own request waits for an answer; the item closes with it.
      case 'support.customer_request_waiting':
        return row.affected_type === 'support_case' && affectedId
          ? [
              {
                definition: SupportActions.readCase,
                label: 'Open the request',
                method: 'GET',
                href: `/v1/cases/${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // R4-OPS-MODULES-02 / SPK-FAC-004: a restriction whose interval ended (or is about to)
      // without a release is settled by the authorized release, which keeps its inspection gate.
      case 'facilities.restriction_unreleased_at_end':
        return row.affected_type === 'restriction' && affectedId
          ? [
              {
                definition: FacilitiesActions.releaseToService,
                label: 'Release the area to service after its inspection',
                method: 'POST',
                href: `/v1/maintenance-restrictions/${affectedId}/release`,
                facilityId,
              },
            ]
          : [];
      // SPK-SCHED-009: what a closure left on the closed space is moved or canceled on its page.
      case 'scheduling.closure_resolution_required':
        return row.affected_type === 'closure' && affectedId
          ? [
              {
                definition: SchedulingActions.manageClosures,
                label: 'Decide what happens to the events',
                method: 'GET',
                href: `/v1/closures/${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // SPK-PAY-004: the fee of a team that left the season is canceled or paid back on the fee.
      case 'finance.withdrawn_team_money':
        return row.affected_type === 'obligation' && affectedId
          ? [
              {
                definition: FinanceActions.manageObligations,
                label: 'Open the fee',
                method: 'GET',
                href: `/v1/obligations/${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // SPK-UX-006, SPK-COMP-004: the games of a team that left are decided one by one, from its list.
      case 'competition.withdrawn_team_games':
        return row.affected_type === 'team_entry' &&
          affectedId &&
          typeof details['seasonId'] === 'string'
          ? [
              {
                definition: CompetitionActions.manageFixtures,
                label: 'Decide about the games',
                method: 'GET',
                href: `/v1/seasons/${details['seasonId']}/fixtures?teamEntryId=${affectedId}`,
                facilityId,
              },
            ]
          : [];
      // SPK-FIX-002: a season with games that have no date is settled by giving them one.
      case 'competition.incomplete_season':
        return row.affected_type === 'season' && affectedId
          ? [
              {
                definition: CompetitionActions.manageFixtures,
                label: 'Give the games a date',
                method: 'GET',
                href: `/v1/seasons/${affectedId}/fixtures?needsDate=true`,
                facilityId,
              },
            ]
          : [];
      default:
        if (row.category.startsWith('facilities.') && row.affected_type === 'maintenance_task') {
          return [
            {
              definition: FacilitiesActions.manageMaintenanceTask,
              label: 'Work the maintenance task',
              method: 'GET',
              href: affectedId ? `/v1/maintenance-tasks/${affectedId}` : null,
              facilityId,
            },
          ];
        }
        return [];
    }
  }

  /**
   * The exception workflow itself, by current status: the kernel's `exceptions.manage`, or — for
   * a viewer who holds the staff role the exception's queue is named after — that role's
   * `exceptions.manage_own_queue` (K-10), the same rule `OperationalExceptions.transition`
   * applies, so the feed offers exactly the lifecycle steps the kernel would accept.
   */
  lifecycleCandidates(row: ExceptionRow, principal?: Principal): Candidate[] {
    const definition = ownQueueDefinition(principal, row.owner_queue) ?? ExceptionActions.manage;
    const make = (verb: 'acknowledge' | 'resolve' | 'close', label: string): Candidate => ({
      definition,
      label,
      method: 'POST',
      href: `/v1/exceptions/${row.id}/${verb}`,
      facilityId: row.facility_id,
      // SUP-01: the lifecycle step itself, so a client never parses `href`.
      verb,
    });
    switch (row.status) {
      case 'open':
        return [
          make('acknowledge', 'Acknowledge'),
          make('resolve', 'Mark resolved'),
          make('close', 'Close'),
        ];
      case 'acknowledged':
        return [make('resolve', 'Mark resolved'), make('close', 'Close')];
      case 'resolved':
        return [make('close', 'Close')];
      default:
        return [];
    }
  }
}

/** `exceptions.manage_own_queue` narrowed to the queue's role when the viewer holds it (K-10). */
function ownQueueDefinition(
  principal: Principal | undefined,
  ownerQueue: string,
): ActionDefinition | null {
  if (principal?.kind !== 'staff') return null;
  const role = StaffRole.safeParse(ownerQueue);
  if (!role.success || !principal.staffRoles.includes(role.data)) return null;
  if (!ExceptionActions.manageOwnQueue.staffRoles.includes(role.data)) return null;
  return { ...ExceptionActions.manageOwnQueue, staffRoles: [role.data] };
}
