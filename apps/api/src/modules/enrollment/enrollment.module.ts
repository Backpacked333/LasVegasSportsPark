import { Module, type OnModuleInit, type Provider } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { EventPayload } from '@sportspark/contracts';
import {
  CapabilityChanged,
  EventHandlerRegistry,
  MODULE_SETTINGS,
  lazyPort,
  moduleSettings,
  runWithTransaction,
  personalData,
} from '../../kernel';
import { CatalogEvents, CatalogModule, CURRENT_PARTICIPATION_IMPL } from '../catalog';
import { CompetitionModule, FORMS_CHECK_IMPL, TEAM_PLAYER_COMMITMENTS_IMPL } from '../competition';
import {
  CommunicationsModule,
  DESK_RESERVATION_STATE_IMPL,
  SESSION_AUDIENCE_IMPL,
} from '../communications';
import { IdentityEvents, IdentityModule } from '../identity';
import { FacilitiesModule } from '../facilities';
import { ClosureImpactContributors, EventChanged, SchedulingModule } from '../scheduling';
import { WorkforceEvents, WorkforceModule } from '../workforce';
import { ApplicationsController } from './controllers/applications.controller';
import { BasketsController } from './controllers/baskets.controller';
import { BookingRostersController } from './controllers/booking-rosters.controller';
import { BookingsController } from './controllers/bookings.controller';
import { CapacityController } from './controllers/capacity.controller';
import { DeskReservationsController } from './controllers/desk-reservations.controller';
import { UniformOrdersController } from './controllers/uniform-orders.controller';
import { EnrollmentsController } from './controllers/enrollments.controller';
import { MeRegistrationsController } from './controllers/me.controller';
import { PackagesMembershipsController } from './controllers/packages-memberships.controller';
import { PlacementController } from './controllers/placement.controller';
import { RegistrationOptionsController } from './controllers/registration-options.controller';
import { EnrollmentOverviewController } from './controllers/overview.controller';
import { SessionBookingsController } from './controllers/session-bookings.controller';
import { WaitlistController } from './controllers/waitlist.controller';
import { YouthController } from './controllers/youth.controller';
import { YouthProgressionController } from './controllers/youth-progression.controller';
import {
  CapacityReleased,
  EnrollmentEvents,
  EnrollmentPackageGEvents,
  HoldExpiryDue,
  MakeupExpiryDue,
} from './enrollment.events';
import { ENROLLMENT_POLICY, enrollmentPolicyWith } from './enrollment.policy';
import type { EnrollmentSettingsValue } from './enrollment.settings';
import './enrollment.settings';
import {
  BASKET_PORT,
  BOOKING_QUERY_IMPL,
  BOOKING_QUERY_PORT,
  CAPACITY_PORT,
  ENROLLMENT_PORT,
  FINANCE_POLICY_IMPL,
  FINANCE_POLICY_PORT,
  MEMBERSHIP_PRICING_PORT,
  SESSION_ROSTER_PORT,
  WAITLIST_PORT,
  noBookings,
  noFinancialConsequence,
  type BookingQueryPort,
  type FinancePolicyPort,
} from './enrollment.ports';
import { enrollmentSystem } from './enrollment.shared';
import { ApplicationsService } from './services/applications.service';
import { BasketsService } from './services/baskets.service';
import { BookingRostersService } from './services/booking-rosters.service';
import { BookingsService } from './services/bookings.service';
import { CapacityService } from './services/capacity.service';
import { CatalogSessions } from './services/catalog-sessions';
import { CompetitionFormsCheck } from './services/competition-forms-check';
import { CurrentParticipationReader } from './services/current-participation';
import { CustomerScope } from './services/customer-scope';
import { DeskReservationStore } from './services/desk-reservation.store';
import { DeskReservationsService } from './services/desk-reservations.service';
import { EnrollmentJobs } from './services/enrollment-jobs';
import { EnrollmentNotices } from './services/enrollment-notices';
import { EnrollmentViews } from './services/enrollment-views';
import { MembershipLedger } from './services/membership-ledger';
import { MembershipPricing } from './services/membership-pricing';
import { RegistrationExtras } from './services/registration-extras';
import { SessionRoster } from './services/session-roster';
import { UniformOrdersService } from './services/uniform-orders.service';
import { MembershipsService } from './services/memberships.service';
import { MergeFollowUp } from './services/merge-follow-up';
import { MyRegistrationsService } from './services/my-registrations.service';
import { RegistrationOptionsService } from './services/registration-options.service';
import { EnrollmentOverviewService } from './services/enrollment-overview.service';
import { EnrollmentsService } from './services/enrollments.service';
import { EnrollmentFacilityScope } from './services/facility-scope';
import { FamilyCalendarService } from './services/family-calendar.service';
import { MakeupsService } from './services/makeups.service';
import { PlacementService } from './services/placement.service';
import { PackageEntitlementsService } from './services/package-entitlements.service';
import { RegistrationEvaluator } from './services/registration-evaluator';
import { SessionBookingsService } from './services/session-bookings.service';
import { SessionCancelPreviewService } from './services/session-cancel-preview.service';
import { SessionCanceledFollowUp } from './services/session-canceled-follow-up';
import { SessionRetimedFollowUp } from './services/session-retimed-follow-up';
import { SessionParticipants } from './services/session-participants';
import { TeamPlayerCommitmentsReader } from './services/team-player-commitments';
import { TrialsService } from './services/trials.service';
import { WaitlistOfferRulesService } from './services/waitlist-offer-rules.service';
import { WaitlistService } from './services/waitlist.service';
import { YouthProgressionService } from './services/youth-progression.service';
import { enrollmentPersonalData } from './personal-data';

const providers: Provider[] = [
  // Policy values the specification leaves to operators (DEC-006, DEC-026..029): proposed defaults.
  // An owner changes the front-desk reservation and unpaid-place values with ENROLLMENT_* settings.
  {
    provide: ENROLLMENT_POLICY,
    inject: [MODULE_SETTINGS('enrollment')],
    useFactory: (settings: EnrollmentSettingsValue) => enrollmentPolicyWith(settings),
  },
  // K-15: ENROLLMENT_* technical settings (enrollment.settings.ts).
  moduleSettings('enrollment'),
  personalData(enrollmentPersonalData),
  // Finance registers FINANCE_POLICY_IMPL (refund, credit, charge on transfer/cancel, DEC-009);
  // until then no financial consequence is asserted. Resolved lazily so there is no import cycle.
  {
    provide: FINANCE_POLICY_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): FinancePolicyPort =>
      lazyPort<FinancePolicyPort>(
        moduleRef,
        FINANCE_POLICY_IMPL,
        noFinancialConsequence,
        'no FINANCE_POLICY_IMPL registered: transfers and cancellations carry no financial consequence',
      ),
  },
  // IF-36: BOOKING_QUERY_PORT resolves BOOKING_QUERY_IMPL, which BookingsService provides (ENR-13).
  {
    provide: BOOKING_QUERY_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): BookingQueryPort =>
      lazyPort<BookingQueryPort>(moduleRef, BOOKING_QUERY_IMPL, noBookings, null),
  },
  RegistrationEvaluator,
  MembershipLedger,
  // SPK-PAY-015 (PA-04): finance asks whether a participant holds a membership entitlement.
  MembershipPricing,
  { provide: MEMBERSHIP_PRICING_PORT, useExisting: MembershipPricing },
  // SPK-PAY-014 (PA-03), SPK-REG-012 (PA-07): tier, day, add-on and uniform choices of a line,
  // the uniform orders that follow a registration, and who a session expects (for entry).
  RegistrationExtras,
  UniformOrdersService,
  SessionRoster,
  { provide: SESSION_ROSTER_PORT, useExisting: SessionRoster },
  PackageEntitlementsService,
  MembershipsService,
  BookingsService,
  { provide: BOOKING_QUERY_IMPL, useExisting: BookingsService },
  // SPK-COND-005 (proposed): rental-group rosters beside the bookings they belong to.
  BookingRostersService,
  YouthProgressionService,
  CatalogSessions,
  EnrollmentFacilityScope,
  EnrollmentViews,
  CustomerScope,
  MyRegistrationsService,
  RegistrationOptionsService,
  // Park UI overview reads (programs overview, registrations home, person activities, discover).
  EnrollmentOverviewService,
  MergeFollowUp,
  EnrollmentNotices,
  EnrollmentJobs,
  CapacityService,
  EnrollmentsService,
  ApplicationsService,
  BasketsService,
  // SPK-REG-006, SPK-PAY-012: reserve now, pay at the front desk.
  DeskReservationStore,
  DeskReservationsService,
  SessionBookingsService,
  WaitlistService,
  WaitlistOfferRulesService,
  MakeupsService,
  TrialsService,
  PlacementService,
  FamilyCalendarService,
  SessionParticipants,
  SessionCanceledFollowUp,
  SessionCancelPreviewService,
  SessionRetimedFollowUp,
  // SPK-AT-009: communications addresses session change notices to the sessions' participants.
  { provide: SESSION_AUDIENCE_IMPL, useExisting: SessionParticipants },
  // SPK-REG-006: communications asks before it writes the reminder of an unpaid place.
  { provide: DESK_RESERVATION_STATE_IMPL, useExisting: DeskReservationStore },
  { provide: ENROLLMENT_PORT, useExisting: EnrollmentsService },
  { provide: CAPACITY_PORT, useExisting: CapacityService },
  { provide: BASKET_PORT, useExisting: BasketsService },
  { provide: WAITLIST_PORT, useExisting: WaitlistService },
  // Fixture readiness "Required forms" (SPK-READY-001): the season's registration offering's
  // required forms, checked against catalog acknowledgments.
  CompetitionFormsCheck,
  { provide: FORMS_CHECK_IMPL, useExisting: CompetitionFormsCheck },
  // SPK-COMP-006 (QA M-5): what the players of a team hold when the team is moved to waiting.
  TeamPlayerCommitmentsReader,
  { provide: TEAM_PLAYER_COMMITMENTS_IMPL, useExisting: TeamPlayerCommitmentsReader },
  // SPK-REG-011: catalog asks what a person takes part in now, to say which waivers they need.
  CurrentParticipationReader,
  { provide: CURRENT_PARTICIPATION_IMPL, useExisting: CurrentParticipationReader },
];

/**
 * EnrollmentModule (specification §3.3 SPK-REG-001..010, §3.6 SPK-PLACE-001..005, §3.13
 * SPK-YOUTH-001..007, §4.4 Participation + Capacity, §4.6 Application/Enrollment/Placement/Hold/
 * SessionBooking machines, §4.7 invariants 2, 3, 7). Owns applications, enrollments, baskets,
 * placement requests, session bookings, capacity pools, holds, allocations, waitlists and offers,
 * makeup entitlements and redemptions, and trial participations. Reads catalog through its
 * offering/policy/pricing ports and session service, competition through its team-entry,
 * eligibility and roster ports (roster additions through its roster command), and identity through
 * its person directory and relationship authority. Exposes the ports finance and entry consume.
 * See README.md.
 */
@Module({
  imports: [
    IdentityModule,
    CatalogModule,
    CompetitionModule,
    SchedulingModule,
    CommunicationsModule,
    WorkforceModule,
    FacilitiesModule,
  ],
  providers,
  controllers: [
    ApplicationsController,
    BasketsController,
    DeskReservationsController,
    EnrollmentsController,
    WaitlistController,
    PlacementController,
    SessionBookingsController,
    YouthController,
    CapacityController,
    UniformOrdersController,
    MeRegistrationsController,
    RegistrationOptionsController,
    EnrollmentOverviewController,
    PackagesMembershipsController,
    BookingsController,
    BookingRostersController,
    YouthProgressionController,
  ],
  exports: [
    RegistrationEvaluator,
    CapacityService,
    EnrollmentsService,
    ApplicationsService,
    BasketsService,
    SessionBookingsService,
    WaitlistService,
    MakeupsService,
    TrialsService,
    PlacementService,
    FamilyCalendarService,
    PackageEntitlementsService,
    MembershipsService,
    BookingsService,
    ENROLLMENT_POLICY,
    FINANCE_POLICY_PORT,
    ENROLLMENT_PORT,
    CAPACITY_PORT,
    BASKET_PORT,
    WAITLIST_PORT,
    BOOKING_QUERY_PORT,
    MEMBERSHIP_PRICING_PORT,
    SESSION_ROSTER_PORT,
  ],
})
export class EnrollmentModule implements OnModuleInit {
  constructor(
    private readonly registry: EventHandlerRegistry,
    private readonly capacity: CapacityService,
    private readonly baskets: BasketsService,
    private readonly waitlist: WaitlistService,
    private readonly offerRules: WaitlistOfferRulesService,
    private readonly bookings: SessionBookingsService,
    private readonly makeups: MakeupsService,
    private readonly sessionParticipants: SessionParticipants,
    private readonly impactContributors: ClosureImpactContributors,
    private readonly mergeFollowUp: MergeFollowUp,
    private readonly notices: EnrollmentNotices,
    private readonly packages: PackageEntitlementsService,
    private readonly memberships: MembershipsService,
    private readonly bookingsG: BookingsService,
    private readonly youthProgression: YouthProgressionService,
    private readonly sessionCanceled: SessionCanceledFollowUp,
    private readonly sessionRetimed: SessionRetimedFollowUp,
    private readonly deskReservationStore: DeskReservationStore,
    private readonly applications: ApplicationsService,
  ) {}

  onModuleInit(): void {
    // SPK-SCHED-009, SPK-AT-009: a closure preview names the enrolled and booked participants of
    // the catalog sessions behind the affected events, and the orders they paid through.
    this.impactContributors.register(
      'enrollment.session_participants',
      (db, organizationId, events) =>
        this.sessionParticipants.closureImpact(db, organizationId, events),
    );
    // Handlers run in the dispatcher's transaction; binding it as the active transaction makes every
    // port read (identity authority, catalog lookups) go through it instead of a second connection.

    // SPK-REG-006: the server-owned hold expiry. One terminal outcome: an already committed or
    // released hold, or one extended to a later instant, is left alone (idempotent under replay).
    this.registry.on<EventPayload<typeof HoldExpiryDue>>(
      HoldExpiryDue.type,
      'enrollment.expire_hold',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          const organizationId = event.organizationId;
          const hold = await this.capacity.expireHoldIfDue(
            ctx.trx,
            organizationId,
            event.payload.holdId,
            event.correlationId,
          );
          if (!hold) return;
          const system = enrollmentSystem(organizationId, 'enrollment.expire_hold');
          switch (hold.owner_kind) {
            case 'basket':
              await this.baskets.onHoldExpired(ctx.trx, organizationId, hold, event.correlationId);
              break;
            case 'waitlist_offer':
              await this.waitlist.onOfferHoldExpired(
                ctx.trx,
                organizationId,
                hold,
                system,
                event.correlationId,
              );
              break;
            case 'session_booking':
              await this.bookings.onHoldExpired(
                ctx.trx,
                organizationId,
                hold,
                system,
                event.correlationId,
              );
              break;
            default:
              break; // placement and staff holds simply lapse
          }
        }),
      { failureOwner: 'program_manager' },
    );
    // SPK-REG-006, SPK-COMMS-002: one reminder before the deadline of a place that is not paid.
    this.registry.on<EventPayload<typeof EnrollmentEvents.deskReminderDue>>(
      EnrollmentEvents.deskReminderDue.type,
      'enrollment.remind_desk_payment',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.deskReservationStore.remindIfWaiting(
            ctx.trx,
            event.organizationId,
            event.payload.reservationId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'front_desk' },
    );
    // SPK-REG-008: freed capacity is offered to the waitlist by priority, each offer holding its place.
    this.registry.on<EventPayload<typeof CapacityReleased>>(
      CapacityReleased.type,
      'enrollment.offer_waitlist',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          // PA-19 (SPK-REG-013): while the organization paused offering by itself, the freed
          // place waits for staff's offer command. Unchanged when the rule is off or never set.
          if (!(await this.offerRules.automaticOffers(ctx.trx, event.organizationId))) return;
          await this.waitlist.offerFromPool(
            ctx.trx,
            event.organizationId,
            event.payload.poolId,
            event.correlationId,
          );
        }),
      { failureOwner: 'program_manager' },
    );
    // SPK-REG-008: once a participant holds a confirmed place (registered directly, transferred,
    // or booked the session), their live waitlist entries for it leave the queue and any open
    // offer is declined, so freed places go to the next real waiter.
    const retire = 'enrollment.retire_redundant_waitlist_entries';
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentConfirmed>>(
      EnrollmentEvents.enrollmentConfirmed.type,
      retire,
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.waitlist.retireRedundantEntries(
            ctx.trx,
            event.organizationId,
            { enrollmentId: event.payload.enrollmentId },
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentTransferred>>(
      EnrollmentEvents.enrollmentTransferred.type,
      retire,
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.waitlist.retireRedundantEntries(
            ctx.trx,
            event.organizationId,
            { enrollmentId: event.payload.toEnrollmentId },
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    // SPK-REG-008, SPK-YOUTH-004: a class that fills after a makeup was booked into one of its days
    // has one child too many that day, and program staff hear of it.
    for (const taken of [
      EnrollmentEvents.enrollmentConfirmed,
      EnrollmentEvents.enrollmentTransferred,
    ]) {
      this.registry.on<{ offeringId: string } | { toOfferingId: string }>(
        taken.type,
        'enrollment.count_session_seats',
        (event, ctx) =>
          runWithTransaction(ctx.trx, () =>
            this.bookings.onPlaceTaken(
              ctx.trx,
              event.organizationId,
              'toOfferingId' in event.payload
                ? event.payload.toOfferingId
                : event.payload.offeringId,
              event.correlationId,
            ),
          ),
        { failureOwner: 'program_manager' },
      );
    }
    for (const booked of [EnrollmentEvents.sessionBooked, EnrollmentEvents.sessionBookingChanged]) {
      this.registry.on<{ bookingId: string; status: string }>(
        booked.type,
        retire,
        async (event, ctx) => {
          if (event.payload.status !== 'confirmed') return;
          await runWithTransaction(ctx.trx, () =>
            this.waitlist.retireRedundantEntries(
              ctx.trx,
              event.organizationId,
              { sessionBookingId: event.payload.bookingId },
              event.correlationId,
            ),
          );
        },
        { failureOwner: 'program_manager' },
      );
    }
    // ENR-11 (SPK-COND-002): a confirmed package purchase issues its credits once; a canceled one
    // revokes them (bookings stay; future ones raise an owned exception).
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentConfirmed>>(
      EnrollmentEvents.enrollmentConfirmed.type,
      'enrollment.issue_package',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          await this.packages.issueForEnrollment(
            ctx.trx,
            event.organizationId,
            event.payload.enrollmentId,
            event.correlationId,
          );
        }),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentCanceled>>(
      EnrollmentEvents.enrollmentCanceled.type,
      'enrollment.revoke_package',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.packages.revokeForEnrollment(
            ctx.trx,
            event.organizationId,
            event.payload.enrollmentId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    // ENR-12 (SPK-COND-001): a confirmed membership starts its term; a canceled one says so and
    // raises an owned exception for bookings after it ended (R2-LIFECYCLES-03).
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentConfirmed>>(
      EnrollmentEvents.enrollmentConfirmed.type,
      'enrollment.start_membership',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.memberships.startForEnrollment(
            ctx.trx,
            event.organizationId,
            event.payload.enrollmentId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentCanceled>>(
      EnrollmentEvents.enrollmentCanceled.type,
      'enrollment.membership_canceled',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.memberships.onCanceled(
            ctx.trx,
            event.organizationId,
            event.payload.enrollmentId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    // R2-LIFECYCLES-03 (SPK-COND-001): a membership completed early (or at its term end) that
    // still has booked sessions after it ended raises an owned exception, as a canceled one does.
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentCompleted>>(
      EnrollmentEvents.enrollmentCompleted.type,
      'enrollment.membership_completed',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.memberships.onCompleted(ctx.trx, event.organizationId, event.payload.enrollmentId),
        ),
      { failureOwner: 'program_manager' },
    );
    // ENR-13 (SPK-COND-003): a paid booking is confirmed only when fully staffed; a canceled or
    // expired line ends its booking; staffing changes re-evaluate it both ways.
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentConfirmed>>(
      EnrollmentEvents.enrollmentConfirmed.type,
      'enrollment.booking_follow_confirmation',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.bookingsG.onEnrollmentConfirmed(
            ctx.trx,
            event.organizationId,
            event.payload.enrollmentId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'scheduler' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentCanceled>>(
      EnrollmentEvents.enrollmentCanceled.type,
      'enrollment.booking_follow_cancellation',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.bookingsG.onEnrollmentCanceled(
            ctx.trx,
            event.organizationId,
            event.payload.enrollmentId,
            event.payload.reason,
            event.payload.previousStatus,
            event.correlationId,
          ),
        ),
      { failureOwner: 'scheduler' },
    );
    // ASYNC-01 (SPK-SCHED-009, SPK-COND-003, §4.12): a booking follows its scheduling events; a
    // closure or any other cancellation of every occurrence ends it with an owned money exception,
    // a lost occurrence of a continuing one is an owned exception, a move moves its times.
    this.registry.on<EventPayload<typeof EventChanged>>(
      EventChanged.type,
      'enrollment.booking_follow_event',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.bookingsG.onSchedulingEventChanged(
            ctx.trx,
            event.organizationId,
            event.payload,
            event.correlationId,
          ),
        ),
      { failureOwner: 'scheduler' },
    );
    this.registry.on<EventPayload<typeof WorkforceEvents.assignmentChanged>>(
      WorkforceEvents.assignmentChanged.type,
      'enrollment.booking_staffing',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.bookingsG.onAssignmentChanged(
            ctx.trx,
            event.organizationId,
            event.payload.targetType,
            event.payload.targetId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'scheduler' },
    );
    // ENR-14 (SPK-YOUTH-005, SPK-COMMS-002): one youth_feedback notice per published assessment
    // or shared recommendation, with no staff content.
    this.registry.on<EventPayload<typeof EnrollmentPackageGEvents.assessmentPublished>>(
      EnrollmentPackageGEvents.assessmentPublished.type,
      'enrollment.notify_assessment_published',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.youthProgression.notifyAssessmentPublished(ctx.trx, event),
        ),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentPackageGEvents.recommendationShared>>(
      EnrollmentPackageGEvents.recommendationShared.type,
      'enrollment.notify_recommendation_shared',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.youthProgression.notifyRecommendationShared(ctx.trx, event),
        ),
      { failureOwner: 'program_manager' },
    );
    // R2-JOURNEYS-01 (SPK-AT-009, SPK-COND-001/002, SPK-YOUTH-004, SPK-REG-008): a session the
    // facility canceled (in the catalog, or by a closure through scheduling) takes its live
    // bookings and waiters with it; what they paid with is returned or raised for a decision.
    this.registry.on<EventPayload<typeof CatalogEvents.sessionCanceled>>(
      CatalogEvents.sessionCanceled.type,
      'enrollment.follow_session_canceled',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.sessionCanceled.onSessionCanceled(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // R2-JOURNEYS-03 (SPK-AT-009, SPK-COMMS-005): a session moved with its scheduling event moves
    // its live bookings' copy of the times, read from the session as it is now.
    this.registry.on<EventPayload<typeof CatalogEvents.sessionRetimed>>(
      CatalogEvents.sessionRetimed.type,
      'enrollment.follow_session_retimed',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          await this.sessionRetimed.onSessionRetimed(ctx.trx, event);
        }),
      { failureOwner: 'program_manager' },
    );
    // SPK-YOUTH-004: an unused makeup lapses at its expiry.
    this.registry.on<EventPayload<typeof MakeupExpiryDue>>(
      MakeupExpiryDue.type,
      'enrollment.expire_makeup',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.makeups.expireIfDue(
            ctx.trx,
            event.organizationId,
            event.payload.makeupEntitlementId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    // ENR-07 (SPK-IAM-007, §4.7 invariant 2): a merge that leaves two equivalent live records
    // raises one owned exception per pair; nothing is canceled or rewritten automatically.
    this.registry.on<EventPayload<typeof IdentityEvents.personsMerged>>(
      IdentityEvents.personsMerged.type,
      'enrollment.follow_person_merge',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          await this.mergeFollowUp.onPersonsMerged(ctx.trx, event.organizationId, event.payload);
        }),
      { failureOwner: 'program_manager' },
    );
    // ENR-09 (SPK-COMMS-002): enrollment composes its own customer notices (IF-22).
    this.registry.on<EventPayload<typeof EnrollmentEvents.waitlistOfferMade>>(
      EnrollmentEvents.waitlistOfferMade.type,
      'enrollment.notify_waitlist_offer',
      (event, ctx) => runWithTransaction(ctx.trx, () => this.notices.waitlistOffer(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // PA-19 (SPK-REG-013): "More time to decide" when staff extend an offer in flight.
    this.registry.on<EventPayload<typeof EnrollmentEvents.waitlistOfferExtended>>(
      EnrollmentEvents.waitlistOfferExtended.type,
      'enrollment.notify_waitlist_offer_extended',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.waitlistOfferExtended(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // CAPABILITIES-04, SPK-YOUTH-004, GAPS-TRIAGE-01: a waiter offer generation retired because no
    // offer could ever be accepted is told why (replay composes nothing new: one notice per event).
    this.registry.on<EventPayload<typeof EnrollmentEvents.waitlistLeft>>(
      EnrollmentEvents.waitlistLeft.type,
      'enrollment.notify_waitlist_retired',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.waitlistRetired(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.placementAssigned>>(
      EnrollmentEvents.placementAssigned.type,
      'enrollment.notify_placement',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.placementAssigned(ctx.trx, event)),
      { failureOwner: 'league_manager' },
    );
    // R2-JOURNEYS-04 (SPK-COMMS-002 "Registration outcome", SPK-AT-023): a confirmed registration
    // is announced once, from the enrollment as it stands when the follow-up runs.
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentConfirmed>>(
      EnrollmentEvents.enrollmentConfirmed.type,
      'enrollment.notify_registration_confirmed',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.enrollmentConfirmed(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // SPK-COMMS-002, SPK-REG-010: a canceled or moved registration is told to the family once,
    // whoever did it.
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentCanceled>>(
      EnrollmentEvents.enrollmentCanceled.type,
      'enrollment.notify_enrollment_canceled',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.enrollmentCanceled(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.enrollmentTransferred>>(
      EnrollmentEvents.enrollmentTransferred.type,
      'enrollment.notify_enrollment_transferred',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.enrollmentTransferred(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // Stage-6 rework of R2-JOURNEYS-01 (SPK-AT-009, SPK-COMMS-002): a booking canceled because the
    // facility canceled its session is announced to the family once (its own change event).
    this.registry.on<EventPayload<typeof EnrollmentEvents.sessionBookingChanged>>(
      EnrollmentEvents.sessionBookingChanged.type,
      'enrollment.notify_session_booking_canceled',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.sessionBookingCanceled(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // SPK-AT-009, SPK-COMMS-002: a session without a booked space has no scheduling change to tell
    // its families of a new time. A cancellation is told by `enrollment.follow_session_canceled`.
    this.registry.on<EventPayload<typeof CatalogEvents.sessionRetimed>>(
      CatalogEvents.sessionRetimed.type,
      'enrollment.notify_session_retimed',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.sessionWithoutSpaceRetimed(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // SPK-YOUTH-004: a makeup nobody hears about is never used.
    this.registry.on<EventPayload<typeof EnrollmentEvents.makeupIssued>>(
      EnrollmentEvents.makeupIssued.type,
      'enrollment.notify_makeup_issued',
      (event, ctx) => runWithTransaction(ctx.trx, () => this.notices.makeupIssued(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof EnrollmentEvents.applicationDecided>>(
      EnrollmentEvents.applicationDecided.type,
      'enrollment.notify_registration_outcome',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () => this.notices.applicationDecided(ctx.trx, event)),
      { failureOwner: 'program_manager' },
    );
    // SPK-REG-002, SPK-REG-011: what the family signs is judged again, so an application that only
    // waited for it does not stay on the staff's list as something to decide.
    this.registry.on<EventPayload<typeof CatalogEvents.acknowledgmentRecorded>>(
      CatalogEvents.acknowledgmentRecorded.type,
      'enrollment.settle_applications_signed',
      (event, ctx) =>
        runWithTransaction(ctx.trx, () =>
          this.applications.onAcknowledgmentRecorded(
            ctx.trx,
            event.organizationId,
            event.payload.subjectPersonId,
            event.correlationId,
          ),
        ),
      { failureOwner: 'program_manager' },
    );
    // SPK-REG-005 / SPK-YOUTH-002: commercial pools follow the catalog limits; staffing pools keep
    // their staff count so a raised commercial limit never bypasses the staffing requirement.
    // R2-RACES-01: the event only says that the limits changed; the pools are sized from the
    // catalog's current units read under the pool locks, never from the payload (deliveries arrive
    // late and out of order).
    this.registry.on<EventPayload<typeof CatalogEvents.offeringUpdated>>(
      CatalogEvents.offeringUpdated.type,
      'enrollment.sync_capacity',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          if (!event.payload.capacityChange) return;
          await this.capacity.syncFromCatalog(
            ctx.trx,
            event.organizationId,
            event.payload.offeringId,
            event.correlationId,
            event.payload.capacityChange.before,
          );
        }),
      { failureOwner: 'program_manager' },
    );
    // CAPABILITIES-03, CAPABILITIES-06 (DEC-016): while a switch was off, offer generation held
    // its queues and renewal notices waited. Once it is enabled again the free places are offered
    // and the notices still owed become due. Disabling needs no follow-up (the gates read the
    // switch at every command). Replay-safe: only free places and unsent notices move.
    this.registry.on<EventPayload<typeof CapabilityChanged>>(
      CapabilityChanged.type,
      'enrollment.resume_after_capability_enabled',
      (event, ctx) =>
        runWithTransaction(ctx.trx, async () => {
          if (event.payload.capability === 'waitlist_offer_rules') {
            // PA-19 (SPK-REG-013): switched off while offers were paused, the pause ends.
            await this.offerRules.onCapabilityChanged(
              ctx.trx,
              event.organizationId,
              event.payload.enabled,
              event.correlationId,
            );
          }
          if (!event.payload.enabled) return;
          await this.waitlist.resumeQueuesOf(
            ctx.trx,
            event.organizationId,
            event.payload.capability,
            event.correlationId,
          );
          if (event.payload.capability === 'memberships') {
            await this.memberships.resumeRenewalNotices(ctx.trx, event.organizationId);
          }
        }),
      { failureOwner: 'program_manager' },
    );
  }
}
