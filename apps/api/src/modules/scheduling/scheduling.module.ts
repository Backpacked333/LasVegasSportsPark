import { Logger, Module, type OnModuleInit, type Provider } from '@nestjs/common';
import type { EventPayload } from '@sportspark/contracts';
import { ModuleRef } from '@nestjs/core';
import { EventHandlerRegistry, moduleSettings, personalData } from '../../kernel';
import { ConflictDetector } from './conflicts/conflict-detector';
import { PartyCommitmentSources } from './conflicts/party-commitment-sources';
import { ClosureImpactController, ClosuresController } from './controllers/closures.controller';
import { EventSeriesController } from './controllers/event-series.controller';
import { EventsController } from './controllers/events.controller';
import { ResourcesController } from './controllers/resources.controller';
import { ScheduleDraftsController } from './controllers/schedule-drafts.controller';
import { ScheduleLimitsController } from './controllers/schedule-limits.controller';
import { SlotHoldsController } from './controllers/slot-holds.controller';
import { PublicScheduleTitles } from './public/public-access';
import {
  FacilityPublicViewController,
  PublicScheduleController,
} from './public/public-schedule.controller';
import { PublicScheduleService } from './public/public-schedule.service';
import { EventChanged } from './scheduling.events';
import { SchedulingSettings } from './scheduling.settings';
import {
  AVAILABILITY_PORT,
  CLOSURE_PORT,
  EVENT_SCHEDULING_PORT,
  FIXTURE_OBLIGATION_IMPL,
  FIXTURE_OBLIGATION_PORT,
  noFixtureObligations,
  RESERVATION_QUERY_PORT,
  type FixtureObligationPort,
} from './ports';
import { DEFAULT_SCHEDULING_POLICY, SCHEDULING_POLICY } from './scheduling.policy';
import { ClosureImpactContributors } from './services/closure-impact-contributors';
import { ClosureLiftGuards } from './services/closure-lift-guards';
import { ClosuresService } from './services/closures.service';
import { EventImportService } from './services/event-import.service';
import { EventSeriesService } from './services/event-series.service';
import { EventWriter } from './services/event-writer';
import { EventsService } from './services/events.service';
import { ResourcesService } from './services/resources.service';
import { ScheduleDraftsService } from './services/schedule-drafts.service';
import { ScheduleInsightsService } from './services/schedule-insights.service';
import { SlotHoldsService } from './services/slot-holds.service';
import { SchedulePlanningService } from './services/schedule-planning.service';
import { SpaceOccupancyService } from './services/space-occupancy.service';
import { schedulingPersonalData } from './personal-data';

/**
 * Resolves the competition module's fixture-obligation implementation lazily (no import cycle);
 * without one, publication verifies no obligations (SPK-SCHED-006 step 4, SPK-FIX-002).
 */
function lazyFixtureObligations(moduleRef: ModuleRef): FixtureObligationPort {
  const logger = new Logger('Scheduling');
  let warned = false;
  return {
    verify: async (check) => {
      try {
        const impl = moduleRef.get<FixtureObligationPort>(FIXTURE_OBLIGATION_IMPL, {
          strict: false,
        });
        return await impl.verify(check);
      } catch (error) {
        if (error instanceof Error && /Nest could not find/.test(error.message)) {
          if (!warned) {
            warned = true;
            logger.warn(
              'no FIXTURE_OBLIGATION_IMPL registered: publication verifies no fixture obligations',
            );
          }
          return noFixtureObligations.verify(check);
        }
        throw error;
      }
    },
  };
}

const providers: Provider[] = [
  { provide: SCHEDULING_POLICY, useValue: DEFAULT_SCHEDULING_POLICY },
  {
    provide: FIXTURE_OBLIGATION_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef) => lazyFixtureObligations(moduleRef),
  },
  PartyCommitmentSources,
  ConflictDetector,
  EventWriter,
  EventSeriesService,
  EventImportService,
  EventsService,
  ResourcesService,
  ClosureLiftGuards,
  ClosureImpactContributors,
  ClosuresService,
  ScheduleDraftsService,
  ScheduleInsightsService,
  SpaceOccupancyService,
  SchedulePlanningService,
  // SPK-SCHED-011 (proposed amendment PA-18): slot holds kept by the server.
  SlotHoldsService,
  // SPK-SCHED-010 (proposed amendment PA-06): the public day schedule and its title registry.
  PublicScheduleTitles,
  PublicScheduleService,
  moduleSettings(SchedulingSettings.module),
  personalData(schedulingPersonalData),
  { provide: EVENT_SCHEDULING_PORT, useExisting: EventsService },
  { provide: AVAILABILITY_PORT, useExisting: EventsService },
  { provide: RESERVATION_QUERY_PORT, useExisting: EventsService },
  { provide: CLOSURE_PORT, useExisting: ClosuresService },
];

/**
 * SchedulingModule (specification §3.7, §3.8 SPK-FIX-005, §4.4 Scheduling, §4.7 invariant 4).
 * Owns resources, configurations, conflict units, operating hours, closures, series, events,
 * reservations, commitments, schedule drafts and publications. Other modules use the exported
 * services and ports; they never write these tables (§4.2). The module consumes one domain event,
 * its own: `scheduling.event_changed` settles the closure work on Today that the change finished.
 */
@Module({
  providers,
  controllers: [
    ResourcesController,
    ClosuresController,
    ClosureImpactController,
    EventsController,
    EventSeriesController,
    ScheduleDraftsController,
    ScheduleLimitsController,
    SlotHoldsController,
    PublicScheduleController,
    FacilityPublicViewController,
  ],
  exports: [
    PublicScheduleTitles,
    PublicScheduleService,
    EventsService,
    ResourcesService,
    ClosuresService,
    ClosureLiftGuards,
    ClosureImpactContributors,
    EventSeriesService,
    ScheduleDraftsService,
    ScheduleInsightsService,
    // SPK-FIX-001: what the calendar already holds, read by the fixture generator.
    SpaceOccupancyService,
    // SPK-FIX-001, SPK-SCHED-004: the limits and other open drafts it plans around.
    SchedulePlanningService,
    // A booking takes the slot of a hold inside its own unit of work (`SlotHoldsService.consume`).
    SlotHoldsService,
    EVENT_SCHEDULING_PORT,
    AVAILABILITY_PORT,
    RESERVATION_QUERY_PORT,
    CLOSURE_PORT,
    FIXTURE_OBLIGATION_PORT,
    SCHEDULING_POLICY,
    // Other modules register the party commitments they hold (SPK-SCHED-004, SPK-STAFF-003).
    PartyCommitmentSources,
  ],
})
export class SchedulingModule implements OnModuleInit {
  constructor(
    private readonly registry: EventHandlerRegistry,
    private readonly closures: ClosuresService,
  ) {}

  onModuleInit(): void {
    // SPK-SCHED-009, SPK-UX-006: a closure's work on Today ends with its last affected event.
    this.registry.on<EventPayload<typeof EventChanged>>(
      EventChanged.type,
      'scheduling.settle_closure_work',
      async (event, ctx) => {
        await this.closures.settleAfterEventChange(
          ctx.trx,
          event.organizationId,
          event.payload.eventId,
          event.correlationId ?? undefined,
        );
      },
      { failureOwner: 'scheduler' },
    );
  }
}
