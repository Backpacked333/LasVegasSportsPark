import { Module, type OnModuleInit } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { EventPayload } from '@sportspark/contracts';
import { EventHandlerRegistry, lazyPort, personalData } from '../../kernel';
import { FacilitiesModule } from '../facilities';
import { IdentityModule } from '../identity';
import { EventChanged, PublicScheduleTitles, SchedulingModule } from '../scheduling';
import { publicSessionTitles } from './public/public-session-titles';
import {
  CURRENT_PARTICIPATION_IMPL,
  CURRENT_PARTICIPATION_PORT,
  OFFERING_LOOKUP_PORT,
  participationUnknown,
  POLICY_PORT,
  PRICING_PORT,
  type CurrentParticipationPort,
} from './catalog.ports';
import { DiscountsController } from './controllers/discounts.controller';
import { EntitlementDefinitionsController } from './controllers/entitlement-definitions.controller';
import { OfferingExtrasController } from './controllers/offering-extras.controller';
import { OfferingsController } from './controllers/offerings.controller';
import { PoliciesController } from './controllers/policies.controller';
import { ProgramsController } from './controllers/programs.controller';
import { WaiversController } from './controllers/waivers.controller';
import { PricingService } from './pricing/pricing.service';
import { AcknowledgmentsService } from './services/acknowledgments.service';
import { DiscountsService } from './services/discounts.service';
import { EntitlementDefinitionsService } from './services/entitlement-definitions.service';
import { OfferingExtrasService } from './services/offering-extras.service';
import { OfferingsService } from './services/offerings.service';
import { PoliciesService } from './services/policies.service';
import { PriceRulesService } from './services/price-rules.service';
import { ProgramsService } from './services/programs.service';
import { SessionsService } from './services/sessions.service';
import { WaiverStatusReader } from './services/waiver-status.reader';
import { WaiversService } from './services/waivers.service';
import { catalogPersonalData } from './personal-data';

/**
 * CatalogModule (specification §3.2 SPK-CAT-001..004, §3.15 SPK-PAY-001..003 price rules and
 * discount definitions, §4.4 Catalog + Policies, SPK-REG-002, SPK-REG-009, SPK-YOUTH-001/002).
 * Owns programs, offerings, sessions, entitlement definitions, policy versions, approvals,
 * acknowledgments, price rules, discount definitions and redemption counters, and (proposed,
 * SPK-REG-011) the waiver keys an offering requires and the overrides of a blocking waiver rule. Depends on identity
 * for person lookups and guardian authority. Consumes `scheduling.event_changed`: a canceled
 * scheduling event cancels the catalog sessions linked to it, any other change gives them the
 * event's current published times (SPK-AT-009, R2-JOURNEYS-03); a session canceled here cancels
 * its event through EVENT_SCHEDULING_PORT (R2-JOURNEYS-02). See README.md.
 */
@Module({
  // Scheduling and facilities are read through their exported services only: publication checks
  // that a rental or party definition names resources and equipment a booking can reserve
  // (SPK-COND-003).
  imports: [IdentityModule, SchedulingModule, FacilitiesModule],
  controllers: [
    ProgramsController,
    EntitlementDefinitionsController,
    PoliciesController,
    OfferingsController,
    OfferingExtrasController,
    DiscountsController,
    WaiversController,
  ],
  providers: [
    personalData(catalogPersonalData),
    ProgramsService,
    EntitlementDefinitionsService,
    PoliciesService,
    AcknowledgmentsService,
    PriceRulesService,
    OfferingExtrasService,
    DiscountsService,
    OfferingsService,
    SessionsService,
    PricingService,
    WaiverStatusReader,
    WaiversService,
    { provide: OFFERING_LOOKUP_PORT, useExisting: OfferingsService },
    { provide: POLICY_PORT, useExisting: PoliciesService },
    { provide: PRICING_PORT, useExisting: PricingService },
    // SPK-REG-011: which waivers a person needs now; enrollment knows what they take part in.
    {
      provide: CURRENT_PARTICIPATION_PORT,
      useFactory: (moduleRef: ModuleRef) =>
        lazyPort<CurrentParticipationPort>(
          moduleRef,
          CURRENT_PARTICIPATION_IMPL,
          participationUnknown,
          'no CURRENT_PARTICIPATION_IMPL registered: which waivers a person needs now is not known',
        ),
      inject: [ModuleRef],
    },
  ],
  exports: [
    ProgramsService,
    EntitlementDefinitionsService,
    PoliciesService,
    AcknowledgmentsService,
    PriceRulesService,
    OfferingExtrasService,
    DiscountsService,
    OfferingsService,
    SessionsService,
    PricingService,
    WaiversService,
    OFFERING_LOOKUP_PORT,
    POLICY_PORT,
    PRICING_PORT,
  ],
})
export class CatalogModule implements OnModuleInit {
  constructor(
    private readonly registry: EventHandlerRegistry,
    private readonly sessions: SessionsService,
    private readonly publicTitles: PublicScheduleTitles,
  ) {}

  onModuleInit(): void {
    // SPK-SCHED-010 (proposed amendment PA-06): on the public schedule a session of an offering
    // that is in the public catalog shows that offering's name; every other session shows its
    // kind in words. Catalog vouches for the name; the event's typed title is never shown.
    this.publicTitles.register('catalog.public_sessions', publicSessionTitles);
    // SPK-AT-009, SPK-SCHED-009: the catalog session follows the scheduling event that reserves
    // its space (scheduling is the authority for the event, catalog for the session): a canceled
    // event cancels it, any other change retimes it to the event's published times (R2-JOURNEYS-03).
    this.registry.on<EventPayload<typeof EventChanged>>(
      EventChanged.type,
      'catalog.follow_scheduling_event',
      async (event, ctx) => {
        await this.sessions.followSchedulingEvent(ctx.trx, event);
      },
      { failureOwner: 'program_manager' },
    );
  }
}
