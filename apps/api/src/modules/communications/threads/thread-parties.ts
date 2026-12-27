import { Inject, Injectable } from '@nestjs/common';
import { errors, type Principal, type ThreadEventCard } from '@sportspark/contracts';
import type { MessageThreadsTable } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuthorizationService,
  CLOCK,
  FacilityDirectory,
  type Clock,
  type Trx,
} from '../../../kernel';
import {
  FIXTURE_PORT,
  TEAM_ENTRY_QUERY_PORT,
  type FixturePort,
  type FixtureSummary,
  type TeamEntryQueryPort,
  type TeamEntrySummary,
} from '../../competition';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { CommunicationsActions } from '../communications.actions';
import { iso, uniqueStrings } from '../communications.shared';
import { TEAM_MEMBERSHIP_PORT, type TeamMembershipPort } from '../ports';

export type ThreadRow = Selectable<MessageThreadsTable>;

/** The team roles that make a person the coach side of a team's threads (SPK-COMMS-010). */
export const COACH_TEAM_ROLES = ['captain', 'co_captain'] as const;

/** Who the caller is in a thread, decided from current authority on every call. */
export type ThreadViewer =
  | { side: 'coach'; personId: string; actingFor: readonly string[] }
  | { side: 'family'; personId: string; actingFor: readonly string[] };

/**
 * The parties of a thread, read from the modules that own them and never from a request
 * (SPK-COMMS-010, proposed amendment PA-12):
 *
 * - the coach side of a team is whoever holds `captain` or `co_captain` on the team entry at the
 *   clock (competition's team-entry port; a youth team's coach is recorded as its captain,
 *   SPK-CAP-001), so a coach who leaves the team stops reading its threads at once and the next
 *   coach takes them over;
 * - the family side of a direct thread is the adult who opened it, for as long as they may act
 *   for the participant (`receive_messages`, or themselves; the identity module's relationship
 *   authority through `AuthorizationService`);
 * - the family side of a team thread is anyone who may act for a participant on the team's
 *   effective roster now (competition's roster port).
 *
 * Anyone else gets NOT_FOUND for the thread, whether or not it exists (§4.10).
 */
@Injectable()
export class ThreadParties {
  constructor(
    private readonly authorization: AuthorizationService,
    private readonly facilities: FacilityDirectory,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly entries: TeamEntryQueryPort,
    @Inject(FIXTURE_PORT) private readonly fixtures: FixturePort,
    @Inject(TEAM_MEMBERSHIP_PORT) private readonly membership: TeamMembershipPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  findTeam(
    organizationId: string,
    teamEntryId: string,
    trx?: Trx,
  ): Promise<TeamEntrySummary | null> {
    return this.entries.findTeamEntry(organizationId, teamEntryId, trx);
  }

  /**
   * The facility a team belongs to: its division's facility (competition's own fact), or null
   * when the team is unknown, has no division, or its division names no facility.
   */
  async facilityOfTeam(
    organizationId: string,
    entry: TeamEntrySummary | null,
    trx?: Trx,
  ): Promise<string | null> {
    if (!entry?.divisionId) return null;
    const division = await this.entries.findDivision(organizationId, entry.divisionId, trx);
    return division?.facilityId ?? null;
  }

  findFixture(
    organizationId: string,
    fixtureId: string,
    trx?: Trx,
  ): Promise<FixtureSummary | null> {
    return this.fixtures.findFixture(organizationId, fixtureId, trx);
  }

  /** The people coaching the team now, in a stable order. */
  async coachesOf(organizationId: string, teamEntryId: string, trx?: Trx): Promise<string[]> {
    const holders = await this.entries.roleHolders(
      organizationId,
      teamEntryId,
      COACH_TEAM_ROLES,
      this.clock.now(),
      trx,
    );
    return uniqueStrings(
      [...holders]
        .sort((a, b) => a.role.localeCompare(b.role) || a.personId.localeCompare(b.personId))
        .map((holder) => holder.personId),
    );
  }

  /** Everyone on the team now: effective roster and role holders. */
  membersOf(organizationId: string, teamEntryId: string, trx?: Trx): Promise<string[]> {
    return this.membership.membersOf(organizationId, teamEntryId, trx);
  }

  /** The team's participants for read counts: members who do not coach it. */
  async participantsOf(organizationId: string, teamEntryId: string, trx?: Trx): Promise<string[]> {
    const coaches = new Set(await this.coachesOf(organizationId, teamEntryId, trx));
    const members = await this.membersOf(organizationId, teamEntryId, trx);
    return members.filter((personId) => !coaches.has(personId));
  }

  /** Team entries the person coaches now. */
  async coachedEntries(organizationId: string, personId: string, trx?: Trx): Promise<string[]> {
    const memberships = await this.entries.entriesOfPerson(
      organizationId,
      personId,
      this.clock.now(),
      trx,
    );
    return uniqueStrings(
      memberships
        .filter((m) => m.roles.some((role) => role === 'captain' || role === 'co_captain'))
        .map((m) => m.teamEntryId),
    );
  }

  /**
   * The participants a customer may write for (themselves when an adult holding the permission
   * over themselves, and everyone they hold `receive_messages` over), each with the teams they
   * are on now.
   */
  async familySubjects(
    principal: Principal,
    trx?: Trx,
  ): Promise<Array<{ personId: string; teamEntryIds: string[] }>> {
    if (!principal.personId || !principal.organizationId) return [];
    if (!(await this.isActiveAdult(principal.organizationId, principal.personId, trx))) return [];
    const subjects = await this.authorization.customerSubjects(
      principal,
      CommunicationsActions.messageCoach,
    );
    const out: Array<{ personId: string; teamEntryIds: string[] }> = [];
    for (const personId of subjects) {
      out.push({
        personId,
        teamEntryIds: await this.membership.teamEntriesOf(principal.organizationId, personId, trx),
      });
    }
    return out;
  }

  /** Only an adult writes to a coach: a child's account never opens or holds a direct thread. */
  async isActiveAdult(organizationId: string, personId: string, trx?: Trx): Promise<boolean> {
    const person = await this.persons.findPerson(organizationId, personId, trx);
    return person !== null && person.kind === 'adult' && person.status === 'active';
  }

  /**
   * Who the caller is in the thread, or NOT_FOUND. The coach side is checked first: a person who
   * coaches the team is never also its family side.
   */
  async viewerOf(principal: Principal, thread: ThreadRow, trx?: Trx): Promise<ThreadViewer> {
    const personId = principal.personId;
    if (!personId || principal.organizationId !== thread.organization_id) {
      throw errors.protectedNotFound('message thread');
    }
    const coach = await this.authorization.decide(
      principal,
      CommunicationsActions.coachTeamMessages,
      this.coachTarget(thread),
    );
    if (coach.allowed && principal.kind !== 'system') {
      return { side: 'coach', personId, actingFor: [personId] };
    }
    if (!(await this.isActiveAdult(thread.organization_id, personId, trx))) {
      throw errors.protectedNotFound('message thread');
    }
    if (thread.kind === 'direct') {
      if (thread.customer_person_id !== personId || !thread.subject_person_id) {
        throw errors.protectedNotFound('message thread');
      }
      await this.authorization.require(principal, CommunicationsActions.messageCoach, {
        type: 'message thread',
        id: thread.id,
        organizationId: thread.organization_id,
        subjectPersonIds: [thread.subject_person_id],
        protected: true,
      });
      return { side: 'family', personId, actingFor: [thread.subject_person_id] };
    }
    const members = new Set(await this.membersOf(thread.organization_id, thread.context_id, trx));
    const subjects = await this.authorization.customerSubjects(
      principal,
      CommunicationsActions.messageCoach,
    );
    const actingFor = subjects.filter((subject) => members.has(subject));
    if (actingFor.length === 0) throw errors.protectedNotFound('message thread');
    return { side: 'family', personId, actingFor };
  }

  /** The authorization target of the coach side: the team entry, as a protected record. */
  coachTarget(thread: Pick<ThreadRow, 'id' | 'organization_id' | 'context_id'>) {
    return {
      type: 'message thread',
      id: thread.id,
      organizationId: thread.organization_id,
      teamEntryId: thread.context_id,
      protected: true,
    } as const;
  }

  /** Names only (identity's person directory): never a contact detail (§4.14). */
  async names(
    organizationId: string,
    personIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, string>> {
    const ids = uniqueStrings(personIds);
    const out = new Map<string, string>();
    if (ids.length === 0) return out;
    const names = await this.persons.displayNames(organizationId, ids, trx);
    for (const id of ids) out.set(id, names.get(id)?.displayName ?? 'Someone');
    return out;
  }

  /** The card of a game as it stands now, or null when it is not a game of this team. */
  async cardOf(
    organizationId: string,
    fixtureId: string,
    teamEntryId: string | null,
    trx?: Trx,
  ): Promise<ThreadEventCard | null> {
    const fixture = await this.fixtures.findFixture(organizationId, fixtureId, trx);
    if (!fixture) return null;
    if (
      teamEntryId !== null &&
      fixture.homeEntryId !== teamEntryId &&
      fixture.awayEntryId !== teamEntryId
    ) {
      return null;
    }
    const home = await this.entries.findTeamEntry(organizationId, fixture.homeEntryId, trx);
    const away = fixture.awayEntryId
      ? await this.entries.findTeamEntry(organizationId, fixture.awayEntryId, trx)
      : null;
    const division = fixture.divisionId
      ? await this.entries.findDivision(organizationId, fixture.divisionId, trx)
      : null;
    const facility = division?.facilityId
      ? (await this.facilities.describe(organizationId, [division.facilityId], trx)).get(
          division.facilityId,
        )
      : undefined;
    return {
      type: 'fixture',
      id: fixture.id,
      title: `${home?.teamName ?? 'A team'} vs ${away?.teamName ?? 'bye'}`,
      status: fixture.status,
      scheduledStart: fixture.scheduledStart ? iso(fixture.scheduledStart) : null,
      scheduledEnd: fixture.scheduledEnd ? iso(fixture.scheduledEnd) : null,
      timezone: facility?.timezone ?? null,
    };
  }
}
