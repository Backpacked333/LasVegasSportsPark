import { Inject, Injectable } from '@nestjs/common';
import type { GamePlayerStanding } from '@sportspark/contracts';
import { CLOCK, type Clock, type Trx } from '../../../kernel';
import { POLICY_PORT, type PolicyPort } from '../../catalog';
import { ROSTER_PORT, type RosterPort } from '../../competition';
import { waiverActivities } from './arrival-checks';
import type { ResolvedActivity } from './activity-resolver';

/**
 * The players a league game expects (SPK-ENTRY-001, SPK-READY-001): both rosters at kickoff, with
 * whether a form or waiver the season asks for is missing and whether the player may play. The same
 * facts a scan at the desk judges one person by (`ArrivalChecks`), as yes or no: which form, or why
 * somebody may not play, is not on a list (§4.14, SPK-DISC-004).
 */
@Injectable()
export class GamePlayers {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(ROSTER_PORT) private readonly rosters: RosterPort,
    @Inject(POLICY_PORT) private readonly policies: PolicyPort,
  ) {}

  /** By person, home side first; null for an activity that is not a league game. */
  async expectedAt(
    organizationId: string,
    activity: ResolvedActivity,
    trx?: Trx,
  ): Promise<Map<string, GamePlayerStanding> | null> {
    if (!activity.fixtureId) return null;
    const players = await this.rosters.playersOfGame(
      organizationId,
      activity.fixtureId,
      activity.start,
      trx,
    );
    const personIds = players.map((p) => p.personId);
    const missing = new Set<string>();
    for (const formId of players.length > 0 ? activity.requiredFormPolicyVersionIds : []) {
      const signed = await this.policies.acknowledgedSubjects(
        organizationId,
        personIds,
        formId,
        trx,
      );
      for (const id of personIds) if (!signed.has(id)) missing.add(id);
    }
    if (players.length > 0 && activity.requiredWaiverKeys.length > 0) {
      const findings = await this.policies.waiverFindings(
        organizationId,
        {
          personIds,
          policyKeys: activity.requiredWaiverKeys,
          at: this.clock.now(),
          activities: waiverActivities(activity),
        },
        trx,
      );
      for (const finding of findings) missing.add(finding.personId);
    }
    return new Map(
      players.map(({ personId, ...player }) => [
        personId,
        { ...player, formsMissing: missing.has(personId) },
      ]),
    );
  }
}
