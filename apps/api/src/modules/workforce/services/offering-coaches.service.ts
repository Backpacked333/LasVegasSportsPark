import { Injectable } from '@nestjs/common';
import {
  PUBLIC_PUBLICATION_STATES,
  type OfferingCoach,
  type OfferingCoaches,
  type Principal,
} from '@sportspark/contracts';
import { OfferingsService, SessionsService } from '../../catalog';
import { MyCompetitionService, TeamAuthority } from '../../competition';
import { organizationOf } from '../workforce.shared';
import { AssignedStaffService } from './assigned-staff.service';

/**
 * `GET /v1/offerings/{id}/coaches`: the coaches of an activity for a customer (parent-app redesign
 * M 3d; SPK-STAFF-002, §4.10, §4.14). It composes facts their owners already serve and writes
 * nothing:
 *
 * - catalog decides who may see the offering (a published state for a customer; protected
 *   NOT_FOUND otherwise) and lists its sessions; an unpublished offering lists nobody, whoever asks;
 * - this module's assignments say who coaches: `kind` coach, accepted or completed only, never of
 *   a retired requirement (`AssignedStaffService.assignedTo`);
 * - competition says which of the reader's own people play on a team the coach leads (the entries
 *   of `GET /v1/me/team-entries`, and the captain or co-captain role on each).
 *
 * The answer carries a name and counts: no person id of the coach, no contact detail (§4.14).
 */
@Injectable()
export class OfferingCoachesService {
  constructor(
    private readonly offerings: OfferingsService,
    private readonly sessions: SessionsService,
    private readonly assigned: AssignedStaffService,
    private readonly myCompetition: MyCompetitionService,
    private readonly teamAuthority: TeamAuthority,
  ) {}

  async forOffering(principal: Principal, offeringId: string): Promise<OfferingCoaches> {
    const organizationId = organizationOf(principal);
    // The offering's own visibility rule: protected NOT_FOUND for a reader who may not see it.
    const offering = await this.offerings.get(principal, offeringId);
    if (!PUBLIC_PUBLICATION_STATES.includes(offering.publicationState)) {
      return { offeringId, coaches: [] };
    }
    const sessions = (await this.sessions.list(principal, offeringId)).filter(
      (session) => session.status !== 'canceled',
    );
    const assigned = (
      await this.assigned.assignedTo(
        organizationId,
        'session',
        sessions.map((session) => session.id),
      )
    ).filter((person) => person.kind === 'coach');
    if (assigned.length === 0) return { offeringId, coaches: [] };

    const byCoach = new Map<string, { displayName: string; sessions: Set<string> }>();
    for (const person of assigned) {
      const coach = byCoach.get(person.personId) ?? {
        displayName: person.displayName,
        sessions: new Set<string>(),
      };
      coach.sessions.add(person.targetId);
      byCoach.set(person.personId, coach);
    }
    // The reader's own people on live team entries (themselves and those they hold `view` over).
    const entries = principal.personId ? await this.myCompetition.teamEntries(principal, {}) : [];
    const coaches: OfferingCoach[] = [];
    for (const [coachPersonId, coach] of byCoach) {
      const coachesTeamsOf: OfferingCoach['coachesTeamsOf'] = [];
      for (const entry of entries) {
        const players = entry.members.filter(
          (member) => member.rosterStatus !== null && member.personId !== coachPersonId,
        );
        if (players.length === 0) continue;
        const leads = await this.teamAuthority.hasTeamRole(
          organizationId,
          coachPersonId,
          entry.teamEntry.id,
          'co_captain',
        );
        if (!leads) continue;
        for (const player of players) {
          coachesTeamsOf.push({ personId: player.personId, teamName: entry.teamName });
        }
      }
      coaches.push({
        displayName: coach.displayName,
        sessionCount: coach.sessions.size,
        coachesTeamsOf,
      });
    }
    coaches.sort(
      (a, b) => b.sessionCount - a.sessionCount || a.displayName.localeCompare(b.displayName),
    );
    return { offeringId, coaches };
  }
}
