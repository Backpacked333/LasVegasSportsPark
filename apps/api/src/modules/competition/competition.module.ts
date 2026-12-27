import { Module, type OnModuleInit, type Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { EventPayload } from '@sportspark/contracts';
import {
  EventHandlerRegistry,
  PeriodicJobRegistry,
  TEAM_AUTHORITY_IMPL,
  lazyPort,
  moduleSettings,
  runWithTransaction,
  type Trx,
  personalData,
} from '../../kernel';
import { IdentityEvents, IdentityModule } from '../identity';
import {
  ClosureImpactContributors,
  EventChanged,
  FIXTURE_OBLIGATION_IMPL,
  PublicScheduleTitles,
  SchedulingModule,
} from '../scheduling';
import {
  ASSIGNMENT_CHECK_IMPL,
  ASSIGNMENT_CHECK_PORT,
  CHANGE_NOTICE_CHECK_IMPL,
  CHANGE_NOTICE_CHECK_PORT,
  changeNoticesUnknown,
  type ChangeNoticeCheckPort,
  FINANCIAL_CONDITIONS_IMPL,
  FINANCIAL_CONDITIONS_PORT,
  FORMS_CHECK_IMPL,
  FORMS_CHECK_PORT,
  TEAM_PLAYER_COMMITMENTS_IMPL,
  TEAM_PLAYER_COMMITMENTS_PORT,
  financialConditionsUnknown,
  formsUnknown,
  noAssignments,
  playerCommitmentsUnknown,
  type AssignmentCheckPort,
  type FinancialConditionsPort,
  type FormsCheckPort,
  type TeamPlayerCommitmentsPort,
} from './competition-matches.ports';
import { BracketsController } from './controllers/brackets.controller';
import { CompetitionOperationsController } from './controllers/competition-operations.controller';
import { CompetitionFieldController } from './controllers/competition-field.controller';
import { LineupsController } from './controllers/lineups.controller';
import { CompetitionsController } from './controllers/competitions.controller';
import { DisciplineController } from './controllers/discipline.controller';
import { InjuryNoticesController } from './controllers/injury-notices.controller';
import { DisputesController } from './controllers/disputes.controller';
import { FixtureGenerationController } from './controllers/fixture-generation.controller';
import { FixturesController } from './controllers/fixtures.controller';
import { ReadinessController } from './controllers/readiness.controller';
import { ResultsController } from './controllers/results.controller';
import { RosterController } from './controllers/roster.controller';
import { SeasonsController } from './controllers/seasons.controller';
import { TeamEntriesController } from './controllers/team-entries.controller';
import { TeamWaitlistController } from './controllers/team-waitlist.controller';
import { TeamsController } from './controllers/teams.controller';
import { TeamWorkspaceController } from './controllers/team-workspace.controller';
import { CompetitionEvents } from './competition.events';
import { TEAM_INVITATION_EXPIRY_JOB } from './competition.policy';
import {
  CompetitionPublicationController,
  PublicCompetitionController,
} from './public/public-competition.controller';
import { PublicCompetitionService } from './public/public-competition.service';
import { CompetitionSettings } from './competition.settings';
import {
  ELIGIBILITY_PORT,
  FIXTURE_PORT,
  READINESS_CHECK_REGISTRY,
  ROSTER_PORT,
  SUSPENSION_CHECK_IMPL,
  SUSPENSION_CHECK_PORT,
  TEAM_ENTRY_QUERY_PORT,
  type ActiveSuspension,
  type SuspensionCheckPort,
} from './ports';
import { AvailabilityRequestsService } from './services/availability-requests.service';
import { BracketsService } from './services/brackets.service';
import { CompetitionImportService } from './services/competition-import.service';
import { CompetitionsService } from './services/competitions.service';
import { DisciplineService } from './services/discipline.service';
import { InjuryNoticesService } from './services/injury-notices.service';
import { DisputesService } from './services/disputes.service';
import { EligibilityService } from './services/eligibility.service';
import { FixtureGenerationService } from './services/fixture-generation.service';
import { FixtureAttendanceService } from './services/fixture-attendance.service';
import { LineupsService } from './services/lineups.service';
import { FixtureObligationsService } from './services/fixture-obligations.service';
import { FixturesService } from './services/fixtures.service';
import { MatchSheetService } from './services/match-sheet.service';
import { MyCompetitionService } from './services/my-competition.service';
import { PlayerProfilesService } from './services/player-profiles.service';
import { PoolsService } from './services/pools.service';
import { InMemoryReadinessCheckRegistry } from './services/readiness-check.registry';
import { ReadinessService } from './services/readiness.service';
import { ResultsAwaitingService } from './services/results-awaiting.service';
import { ResultsService } from './services/results.service';
import { RosterService } from './services/roster.service';
import { SeasonsService } from './services/seasons.service';
import { StandingsService } from './services/standings.service';
import { TeamAuthority } from './services/team-authority.service';
import { TeamEntriesService } from './services/team-entries.service';
import {
  EXPIRE_TEAM_PLACE_OFFER_HANDLER,
  TeamWaitlistService,
} from './services/team-waitlist.service';
import { TeamsService } from './services/teams.service';
import { WithdrawnTeamGames } from './services/withdrawn-team-games.service';
import { competitionPersonalData } from './personal-data';

/**
 * SUSPENSION_CHECK_PORT: an external SUSPENSION_CHECK_IMPL when one is registered, else the
 * module's DisciplineService. Only a found implementation is cached.
 */
function suspensionAuthority(moduleRef: ModuleRef): SuspensionCheckPort {
  let external: SuspensionCheckPort | null = null;
  const resolve = (): SuspensionCheckPort => {
    if (external) return external;
    try {
      external = moduleRef.get<SuspensionCheckPort>(SUSPENSION_CHECK_IMPL, { strict: false });
    } catch {
      external = null;
    }
    return external ?? moduleRef.get(DisciplineService, { strict: true });
  };
  return {
    activeSuspensions: (organizationId, personId, at, scope, trx) =>
      resolve().activeSuspensions(organizationId, personId, at, scope, trx),
    // R4-CARRY-01: the batched read when the implementation offers one, else person by person.
    activeSuspensionsOfMany: async (organizationId, subjects, at, scope, trx) => {
      const authority = resolve();
      if (authority.activeSuspensionsOfMany) {
        return authority.activeSuspensionsOfMany(organizationId, subjects, at, scope, trx);
      }
      const out = new Map<string, ActiveSuspension[]>();
      for (const subject of subjects) {
        out.set(
          subject.personId,
          await authority.activeSuspensions(organizationId, subject.personId, at, scope, trx),
        );
      }
      return out;
    },
  };
}

const providers: Provider[] = [
  // K-15: COMPETITION_* settings (competition.settings.ts).
  moduleSettings(CompetitionSettings.module),
  personalData(competitionPersonalData),
  TeamAuthority,
  // Kernel registration: the authorization step "team role" reads effective team_roles rows.
  { provide: TEAM_AUTHORITY_IMPL, useExisting: TeamAuthority },
  // Discipline (part 2) is the suspension authority (SPK-CAP-004 "suspension status", SPK-AT-013).
  // An implementation registered elsewhere under SUSPENSION_CHECK_IMPL (a future cross-program
  // authority, or a test double) takes precedence; otherwise this module's own discipline records
  // answer. Both are resolved at call time, so the eligibility and discipline services have no cycle.
  {
    provide: SUSPENSION_CHECK_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): SuspensionCheckPort => suspensionAuthority(moduleRef),
  },
  { provide: READINESS_CHECK_REGISTRY, useClass: InMemoryReadinessCheckRegistry },
  // Ports other modules fill in later (workforce assignments, catalog forms, finance conditions):
  // deterministic defaults report "unknown", never "ok" (SPK-READY-002).
  {
    provide: ASSIGNMENT_CHECK_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): AssignmentCheckPort =>
      lazyPort<AssignmentCheckPort>(
        moduleRef,
        ASSIGNMENT_CHECK_IMPL,
        noAssignments,
        'no ASSIGNMENT_CHECK_IMPL registered: only league administration may submit results',
      ),
  },
  {
    provide: FORMS_CHECK_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): FormsCheckPort =>
      lazyPort<FormsCheckPort>(
        moduleRef,
        FORMS_CHECK_IMPL,
        formsUnknown,
        'no FORMS_CHECK_IMPL registered: required forms are reported as unknown',
      ),
  },
  {
    provide: FINANCIAL_CONDITIONS_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): FinancialConditionsPort =>
      lazyPort<FinancialConditionsPort>(
        moduleRef,
        FINANCIAL_CONDITIONS_IMPL,
        financialConditionsUnknown,
        'no FINANCIAL_CONDITIONS_IMPL registered: financial conditions are reported as unknown',
      ),
  },
  {
    provide: CHANGE_NOTICE_CHECK_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): ChangeNoticeCheckPort =>
      lazyPort<ChangeNoticeCheckPort>(
        moduleRef,
        CHANGE_NOTICE_CHECK_IMPL,
        changeNoticesUnknown,
        'no CHANGE_NOTICE_CHECK_IMPL registered: change notice delivery is reported as unknown',
      ),
  },
  {
    // SPK-COMP-006 (QA M-5): enrollment answers what a waiting team's players hold.
    provide: TEAM_PLAYER_COMMITMENTS_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): TeamPlayerCommitmentsPort =>
      lazyPort<TeamPlayerCommitmentsPort>(
        moduleRef,
        TEAM_PLAYER_COMMITMENTS_IMPL,
        playerCommitmentsUnknown,
        'no TEAM_PLAYER_COMMITMENTS_IMPL registered: what the players of a waiting team hold is unknown',
      ),
  },
  CompetitionsService,
  SeasonsService,
  TeamsService,
  EligibilityService,
  TeamEntriesService,
  RosterService,
  FixturesService,
  StandingsService,
  BracketsService,
  DisciplineService,
  InjuryNoticesService,
  ResultsService,
  DisputesService,
  FixtureGenerationService,
  ReadinessService,
  FixtureObligationsService,
  MyCompetitionService,
  MatchSheetService,
  AvailabilityRequestsService,
  PoolsService,
  CompetitionImportService,
  PlayerProfilesService,
  FixtureAttendanceService,
  LineupsService,
  ResultsAwaitingService,
  TeamWaitlistService,
  WithdrawnTeamGames,
  PublicCompetitionService,
  // Scheduling publication step 4 (SPK-SCHED-006, SPK-FIX-002) resolves this lazily by token.
  { provide: FIXTURE_OBLIGATION_IMPL, useExisting: FixtureObligationsService },
  { provide: TEAM_ENTRY_QUERY_PORT, useExisting: TeamEntriesService },
  { provide: ROSTER_PORT, useExisting: RosterService },
  { provide: FIXTURE_PORT, useExisting: FixturesService },
  { provide: ELIGIBILITY_PORT, useExisting: EligibilityService },
];

/**
 * CompetitionModule (specification §3.4 SPK-COMP-001..005, §3.5 SPK-CAP-001..005, §3.8
 * SPK-FIX-001..005, §3.9 SPK-READY-001..004, §3.11 SPK-RESULT-001..005, §3.12 SPK-DISC-001..005,
 * §4.4 Competition, Matches and Discipline, SPK-STAFF-005, SPK-AT-002/003/010/011/013/014).
 * Part 1 owns the core model (competitions, rule-set versions, seasons, divisions, teams, entries,
 * roles, rosters, invitations, join requests, fixtures, RSVPs); part 2 adds result revisions,
 * standings, brackets, fixture specifications and solver runs, incidents, decisions, suspensions,
 * disputes, appeals and the readiness evaluator. Registers the kernel's team authority, the
 * scheduling module's fixture-obligation check and its own suspension authority; it never writes
 * identity or scheduling tables (§4.2).
 */
@Module({
  imports: [IdentityModule, SchedulingModule],
  providers,
  controllers: [
    CompetitionsController,
    SeasonsController,
    TeamsController,
    TeamEntriesController,
    TeamWaitlistController,
    PublicCompetitionController,
    CompetitionPublicationController,
    RosterController,
    FixturesController,
    ResultsController,
    BracketsController,
    FixtureGenerationController,
    ReadinessController,
    DisputesController,
    DisciplineController,
    InjuryNoticesController,
    TeamWorkspaceController,
    CompetitionOperationsController,
    CompetitionFieldController,
    LineupsController,
  ],
  exports: [
    CompetitionsService,
    SeasonsService,
    TeamsService,
    EligibilityService,
    TeamEntriesService,
    RosterService,
    FixturesService,
    StandingsService,
    BracketsService,
    DisciplineService,
    InjuryNoticesService,
    ResultsService,
    DisputesService,
    FixtureGenerationService,
    ReadinessService,
    FixtureObligationsService,
    MyCompetitionService,
    MatchSheetService,
    AvailabilityRequestsService,
    PoolsService,
    CompetitionImportService,
    PlayerProfilesService,
    FixtureAttendanceService,
    ResultsAwaitingService,
    TeamWaitlistService,
    PublicCompetitionService,
    TeamAuthority,
    TEAM_AUTHORITY_IMPL,
    FIXTURE_OBLIGATION_IMPL,
    TEAM_ENTRY_QUERY_PORT,
    ROSTER_PORT,
    FIXTURE_PORT,
    ELIGIBILITY_PORT,
    SUSPENSION_CHECK_PORT,
    READINESS_CHECK_REGISTRY,
    ASSIGNMENT_CHECK_PORT,
    FORMS_CHECK_PORT,
    FINANCIAL_CONDITIONS_PORT,
    CHANGE_NOTICE_CHECK_PORT,
    TEAM_PLAYER_COMMITMENTS_PORT,
  ],
})
export class CompetitionModule implements OnModuleInit {
  constructor(
    private readonly registry: EventHandlerRegistry,
    private readonly jobs: PeriodicJobRegistry,
    private readonly fixtures: FixturesService,
    private readonly roster: RosterService,
    private readonly impactContributors: ClosureImpactContributors,
    private readonly waitlist: TeamWaitlistService,
    private readonly publicTitles: PublicScheduleTitles,
    private readonly publicCompetitions: PublicCompetitionService,
    private readonly withdrawnTeamGames: WithdrawnTeamGames,
  ) {}

  onModuleInit(): void {
    // CMP-07 (IF-24, §4.12): pending team invitations past expiry are expired in the background.
    this.jobs.register({
      ...TEAM_INVITATION_EXPIRY_JOB,
      run: (context) => this.roster.expireDueInvitations(context),
    });
    // CMP-08 (SPK-IAM-007, §4.7 invariant 2): a merge that leaves the survivor and the merged person
    // on one entry raises one league-manager exception; nothing is rewritten.
    this.registry.on<EventPayload<typeof IdentityEvents.personsMerged>>(
      IdentityEvents.personsMerged.type,
      'competition.follow_person_merge',
      async (event, ctx) => {
        await this.roster.followPersonMerge(event, ctx);
      },
      { failureOwner: 'league_manager' },
    );
    // SPK-SCHED-009, SPK-AT-009: a closure preview names the rostered players of the committed
    // teams (the customers of a fixture), effective at the event's start.
    this.impactContributors.register(
      'competition.rostered_players',
      async (db, organizationId, events) => {
        const customers = [];
        for (const event of events) {
          for (const team of event.commitments.filter((c) => c.partyType === 'team')) {
            const members = await this.roster.effectiveRoster(
              organizationId,
              team.partyId,
              new Date(event.scheduledStart),
              db as Trx,
            );
            for (const member of members) {
              customers.push({
                personId: member.personId,
                eventIds: [event.eventId],
                via: ['roster' as const],
              });
            }
          }
        }
        return { customers };
      },
    );
    // SPK-SCHED-010 (proposed amendment PA-06): on the public facility schedule a game reads
    // its team names and score only when its competition is public; competition vouches for
    // those titles, scheduling shows "League game" for every other.
    this.publicTitles.register('competition.public_fixtures', (db, organizationId, events) =>
      this.publicCompetitions.fixtureTitles(db, organizationId, events),
    );
    // SPK-COMP-006 (proposed amendment PA-10): the server-owned expiry of a place offered to a
    // waiting team. One terminal outcome: an offer already accepted, declined, withdrawn or
    // expired is left alone (idempotent under replay).
    this.registry.on<EventPayload<typeof CompetitionEvents.teamPlaceOfferExpiryDue>>(
      CompetitionEvents.teamPlaceOfferExpiryDue.type,
      EXPIRE_TEAM_PLACE_OFFER_HANDLER,
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          await this.waitlist.expireIfDue(
            ctx.trx,
            event.organizationId,
            event.payload.offerId,
            event.correlationId,
          );
        }),
      { failureOwner: 'league_manager' },
    );
    // SPK-UX-006, SPK-COMP-004: a team that leaves the season with games ahead is asked about once;
    // the item ends when no game of the team is ahead.
    this.registry.on<EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>>(
      CompetitionEvents.teamEntryStatusChanged.type,
      'competition.flag_withdrawn_team_games',
      (event, ctx) => this.withdrawnTeamGames.teamLeft(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.fixtureChanged>>(
      CompetitionEvents.fixtureChanged.type,
      'competition.settle_withdrawn_team_games',
      (event, ctx) => this.withdrawnTeamGames.gameChanged(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.seasonUpdated>>(
      CompetitionEvents.seasonUpdated.type,
      'competition.settle_withdrawn_team_games_season',
      (event, ctx) => this.withdrawnTeamGames.seasonChanged(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.withdrawnTeamGamesOverDue>>(
      CompetitionEvents.withdrawnTeamGamesOverDue.type,
      'competition.settle_withdrawn_team_games_over',
      (event, ctx) => this.withdrawnTeamGames.gamesOver(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    // The scheduling module owns time and space; a fixture keeps a copy of its event's instants and
    // follows moves and cancellations made directly in scheduling (idempotent under replay).
    this.registry.on<EventPayload<typeof EventChanged>>(
      EventChanged.type,
      'competition.sync_fixture_schedule',
      async (event, ctx) => {
        await this.fixtures.onSchedulingEventChanged(event, ctx);
      },
      { failureOwner: 'league_manager' },
    );
  }
}
