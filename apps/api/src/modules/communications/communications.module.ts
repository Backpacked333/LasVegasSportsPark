import {
  Inject,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
  type Provider,
} from '@nestjs/common';
import { DeliveryReceiptSchema, type EventPayload } from '@sportspark/contracts';
import { ModuleRef } from '@nestjs/core';
import {
  APP_CONFIG,
  BackgroundWorkers,
  EventHandlerRegistry,
  INTEGRATION_REGISTRY,
  Inbox,
  PeriodicJobRegistry,
  lazyPort,
  moduleSettings,
  type AppConfig,
  type IntegrationRegistryPort,
  personalData,
} from '../../kernel';
import { CatalogEvents, CatalogModule } from '../catalog';
import {
  CHANGE_NOTICE_CHECK_IMPL,
  CompetitionEvents,
  CompetitionModule,
  FieldEvents,
  MatchEvents,
} from '../competition';
import { IdentityEvents, IdentityModule } from '../identity';
import {
  ClosureImpactContributors,
  EventChanged,
  EventsChangedTogether,
  SchedulePublished,
  SchedulingModule,
} from '../scheduling';
import { DeliveryRequested, ThreadMessagePosted } from './communications.events';
import { COMMUNICATIONS_POLICY, DEFAULT_COMMUNICATIONS_POLICY } from './communications.policy';
import { CalendarFeedController } from './controllers/calendar-feed.controller';
import { DeliveryAttemptsController } from './controllers/delivery-attempts.controller';
import { MeCommunicationsController } from './controllers/me.controller';
import {
  AudienceCountsController,
  NotificationsController,
} from './controllers/notifications.controller';
import { MessageSequencesController } from './controllers/message-sequences.controller';
import { MessageThreadsController } from './controllers/message-threads.controller';
import { PublicLinksController } from './controllers/public-links.controller';
import { MessagingWebhooksController } from './controllers/webhooks.controller';
import {
  asTheEventSays,
  CHANNEL_PROVIDERS,
  DESK_RESERVATION_STATE_IMPL,
  DESK_RESERVATION_STATE_PORT,
  noSessionAudience,
  SESSION_AUDIENCE_IMPL,
  SESSION_AUDIENCE_PORT,
  TEAM_MEMBERSHIP_PORT,
  type ChannelProviderPort,
  type DeskReservationStatePort,
  type SessionAudiencePort,
} from './ports';
import {
  WEBHOOK_PROVIDERS,
  channelIntegrations,
  selectChannelProviders,
} from './providers/channel-providers';
import {
  FakeEmailProvider,
  FakePushProvider,
  FakeSmsProvider,
} from './providers/fake-messaging.provider';
import { ActivityReminders } from './services/activity-reminders';
import { AudienceResolver } from './services/audience-resolver';
import { CalendarEntriesService } from './services/calendar-entries.service';
import { CalendarFeedsService } from './services/calendar-feeds.service';
import { CodeMailSenderWorker } from './services/code-mail-sender';
import { CompetitionTeamMembership } from './services/competition-team-membership';
import { ChangeNoticeCheck } from './services/change-notice-check';
import { Channels } from './services/channels';
import { CompetitionNotices } from './services/competition-notices';
import { DeskReservationNotices } from './services/desk-reservation-notices';
import { DisputeNotices } from './services/dispute-notices';
import { SuspensionNotices } from './services/suspension-notices';
import { TeamEntryNotices } from './services/team-entry-notices';
import { TeamWaitingNotices } from './services/team-waiting-notices';
import { DeliveryGauges } from './services/delivery-gauges';
import { DeliveryReconciliationService } from './services/delivery-reconciliation.service';
import { DeliveryRetryService } from './services/delivery-retry.service';
import { DeliveryWorker } from './services/delivery-worker';
import { InboxService } from './services/inbox.service';
import { NotificationsService } from './services/notifications.service';
import { IncidentFamilyNoticeController } from './controllers/incident-family-notice.controller';
import { IncidentFamilyNoticeService } from './services/incident-family-notice.service';
import { NotSeenService } from './services/not-seen.service';
import { MergedPersons } from './services/merged-persons';
import { MessageLinks } from './services/message-links';
import { PersonMergeFollowUp } from './services/person-merge-follow-up';
import { NotificationSettingsService } from './services/notification-settings.service';
import { PreferencesService } from './services/preferences.service';
import { PushDevicesService } from './services/push-devices.service';
import { PushReceiptCheck } from './services/push-receipt-check';
import { PushReceipts } from './services/push-receipts';
import { RecipientAddresses } from './services/recipient-addresses';
import { OpenGroups } from './services/open-groups';
import { ScheduleNotices } from './services/schedule-notices';
import { UndeliverableAddresses } from './services/undeliverable-addresses';
import { UnsubscribeService } from './services/unsubscribe.service';
import { WaitingNotices } from './services/waiting-notices';
import { MessageScheduleService } from './sequences/message-schedule.service';
import {
  DEFAULT_MESSAGE_SEQUENCE_POLICY,
  MESSAGE_SEQUENCE_POLICY,
} from './sequences/message-sequences.policy';
import { MessageSequencesService } from './sequences/message-sequences.service';
import { MessageTemplatesService } from './sequences/message-templates.service';
import { ScheduledMessageSender } from './sequences/scheduled-message-sender';
import { SubjectFactsReader } from './sequences/subject-facts';
import { MessageThreadReviewsService } from './threads/message-thread-reviews.service';
import { MessageThreadsService } from './threads/message-threads.service';
import { DEFAULT_MESSAGING_POLICY, MESSAGING_POLICY } from './threads/messaging.policy';
import { ThreadNotices } from './threads/thread-notices';
import { ThreadParties } from './threads/thread-parties';
import { communicationsPersonalData } from './personal-data';

const providers: Provider[] = [
  { provide: COMMUNICATIONS_POLICY, useValue: DEFAULT_COMMUNICATIONS_POLICY },
  // K-15, IF-43: the communication policy's settings without defaults (DEC-012).
  moduleSettings('communications'),
  personalData(communicationsPersonalData),
  // Provider-selection gate (§5.2, DEC-020): one deterministic fake per external channel.
  FakePushProvider,
  FakeEmailProvider,
  FakeSmsProvider,
  // MESSAGING_<CHANNEL>_PROVIDER (§5.2, DEC-020): the fake outside production, a real adapter when
  // it is named with everything it needs, or nothing (`none`).
  {
    provide: CHANNEL_PROVIDERS,
    inject: [APP_CONFIG, FakePushProvider, FakeEmailProvider, FakeSmsProvider],
    useFactory: (config: AppConfig, ...fakes: ChannelProviderPort[]): ChannelProviderPort[] =>
      selectChannelProviders(config, fakes),
  },
  // Team audiences and calendar scopes read the competition module's effective roster (§4.2).
  CompetitionTeamMembership,
  { provide: TEAM_MEMBERSHIP_PORT, useExisting: CompetitionTeamMembership },
  // SPK-AT-009: participants of the catalog sessions behind a scheduling event (enrollment).
  {
    provide: SESSION_AUDIENCE_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): SessionAudiencePort =>
      lazyPort(moduleRef, SESSION_AUDIENCE_IMPL, noSessionAudience, null),
  },
  // SPK-REG-006: whether a reserved place still waits for its money (enrollment).
  {
    provide: DESK_RESERVATION_STATE_PORT,
    inject: [ModuleRef],
    useFactory: (moduleRef: ModuleRef): DeskReservationStatePort =>
      lazyPort(moduleRef, DESK_RESERVATION_STATE_IMPL, asTheEventSays, null),
  },
  AudienceResolver,
  MergedPersons,
  RecipientAddresses,
  UndeliverableAddresses,
  MessageLinks,
  Channels,
  UnsubscribeService,
  PreferencesService,
  NotificationSettingsService,
  WaitingNotices,
  NotificationsService,
  NotSeenService,
  IncidentFamilyNoticeService,
  DeliveryWorker,
  DeliveryGauges,
  CodeMailSenderWorker,
  InboxService,
  CalendarEntriesService,
  CalendarFeedsService,
  OpenGroups,
  ScheduleNotices,
  PushDevicesService,
  PushReceipts,
  PushReceiptCheck,
  DeliveryRetryService,
  DeliveryReconciliationService,
  CompetitionNotices,
  DisputeNotices,
  SuspensionNotices,
  TeamWaitingNotices,
  DeskReservationNotices,
  // SPK-COMP-004: registers its own handlers (`communications.notify_team_entry_decision`,
  // `communications.notify_team_placed`).
  TeamEntryNotices,
  PersonMergeFollowUp,
  ActivityReminders,
  // Fixture readiness "Material change notifications" (SPK-READY-001): this module's delivery
  // evidence for the schedule-change notice.
  ChangeNoticeCheck,
  { provide: CHANGE_NOTICE_CHECK_IMPL, useExisting: ChangeNoticeCheck },
  // SPK-COMMS-009 (proposed amendment PA-05, capability message_sequences): templates, sequences
  // and the message schedule of a season or an offering. The assumed defaults are policy content
  // (DEC-099 pending).
  { provide: MESSAGE_SEQUENCE_POLICY, useValue: DEFAULT_MESSAGE_SEQUENCE_POLICY },
  SubjectFactsReader,
  MessageScheduleService,
  MessageTemplatesService,
  MessageSequencesService,
  ScheduledMessageSender,
  // SPK-COMMS-010 (proposed amendment PA-12, capability coach_messaging): a family and a coach
  // writing through the park, and the team thread. Length, rate and withdrawal values are policy
  // content (DEC-109, DEC-110 pending).
  { provide: MESSAGING_POLICY, useValue: DEFAULT_MESSAGING_POLICY },
  ThreadParties,
  MessageThreadsService,
  MessageThreadReviewsService,
  ThreadNotices,
];

/**
 * CommunicationsModule (specification §3.18 SPK-COMMS-001..008, §4.4 Communications, §4.5
 * "Messages must represent actual delivery states", §4.7 invariant 10, SPK-IAM-006, SPK-AT-017,
 * SPK-UX-003/006). Owns notifications, recipients, delivery attempts, preferences,
 * acknowledgments, calendar feeds and its own calendar-entry projection. Recipients come from
 * identity's current permissions and staff directory and from competition's effective roster;
 * contact points are read through identity's exported service. See README.md.
 */
@Module({
  imports: [IdentityModule, SchedulingModule, CompetitionModule, CatalogModule],
  providers,
  controllers: [
    NotificationsController,
    AudienceCountsController,
    DeliveryAttemptsController,
    MeCommunicationsController,
    CalendarFeedController,
    MessagingWebhooksController,
    PublicLinksController,
    MessageSequencesController,
    MessageThreadsController,
    IncidentFamilyNoticeController,
  ],
  exports: [
    MessageThreadsService,
    MessageThreadReviewsService,
    MESSAGING_POLICY,
    NotificationsService,
    PreferencesService,
    NotificationSettingsService,
    InboxService,
    CalendarFeedsService,
    CalendarEntriesService,
    DeliveryWorker,
    AudienceResolver,
    ScheduleNotices,
    PushDevicesService,
    DeliveryRetryService,
    DeliveryReconciliationService,
    ActivityReminders,
    MessageScheduleService,
    MessageTemplatesService,
    MessageSequencesService,
    ScheduledMessageSender,
    MESSAGE_SEQUENCE_POLICY,
    CHANNEL_PROVIDERS,
    TEAM_MEMBERSHIP_PORT,
    COMMUNICATIONS_POLICY,
    FakePushProvider,
    FakeEmailProvider,
    FakeSmsProvider,
  ],
})
export class CommunicationsModule implements OnModuleInit, OnModuleDestroy {
  constructor(
    private readonly backgroundWorkers: BackgroundWorkers,
    private readonly registry: EventHandlerRegistry,
    private readonly inbox: Inbox,
    private readonly notifications: NotificationsService,
    private readonly scheduleNotices: ScheduleNotices,
    private readonly worker: DeliveryWorker,
    private readonly impactContributors: ClosureImpactContributors,
    private readonly pushDevices: PushDevicesService,
    private readonly competitionNotices: CompetitionNotices,
    private readonly suspensionNotices: SuspensionNotices,
    private readonly disputeNotices: DisputeNotices,
    private readonly teamWaitingNotices: TeamWaitingNotices,
    private readonly deskReservationNotices: DeskReservationNotices,
    private readonly mergeFollowUp: PersonMergeFollowUp,
    private readonly waitingNotices: WaitingNotices,
    private readonly reminders: ActivityReminders,
    private readonly pushReceiptCheck: PushReceiptCheck,
    private readonly messageSchedule: MessageScheduleService,
    private readonly scheduledMessageSender: ScheduledMessageSender,
    private readonly threadNotices: ThreadNotices,
    private readonly periodicJobs: PeriodicJobRegistry,
    @Inject(INTEGRATION_REGISTRY) private readonly integrations: IntegrationRegistryPort,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    // §5.1, §5.2 (COM-01, K-09, DEC-020): the channel adapters this process sends with. A real one
    // is refused here, and the process with it, until the messaging decision is recorded.
    for (const entry of channelIntegrations(this.config)) this.integrations.register(entry);
    // SPK-REG-006, SPK-PAY-012: a place reserved to be paid at the desk, and its release.
    this.deskReservationNotices.register(this.registry);
    // COM-06 (SPK-CAP-001 "remind", K-06): composes nothing until the lead time is configured.
    this.periodicJobs.register(this.reminders.job());
    // SPK-COMMS-004, SPK-UX-001: what became of accepted push notices; retires dead devices. Does
    // nothing with a push provider that has no later answers, or with none.
    this.periodicJobs.register(this.pushReceiptCheck.job());
    // SPK-COMMS-009 (proposed amendment PA-05): sends confirmed messages of sequences that are
    // due; nothing unconfirmed, and nothing while message sequences are turned off.
    this.periodicJobs.register(this.scheduledMessageSender.job());
    // SPK-SCHED-009 "messages": a closure preview names the unsent notices about affected events.
    this.impactContributors.register(
      'communications.pending_notices',
      (db, organizationId, events) =>
        this.scheduleNotices.closureImpact(db, organizationId, events),
    );
    // §4.1, §4.12: the provider-facing poll loop belongs to the worker process (worker.ts starts
    // every registered background worker); request-serving API processes never run it. Tests
    // drive `runOnce()` directly.
    this.backgroundWorkers.register({
      name: 'communications.delivery_worker',
      start: () => this.worker.start(),
      stop: () => this.worker.stop(),
    });
    // Dispatch (SPK-COMMS-003): the transactional half of `communications.delivery_requested`
    // re-checks every recipient against current authority and creates the delivery attempts; the
    // provider hand-off happens in DeliveryWorker OUTSIDE any transaction (§4.11), nudged after
    // commit and otherwise picked up by its poll loop.
    this.registry.on<EventPayload<typeof DeliveryRequested>>(
      DeliveryRequested.type,
      'communications.dispatch_notification',
      async (event, ctx) => {
        await this.notifications.dispatch(
          ctx.trx,
          event.organizationId,
          event.payload.notificationId,
          event.correlationId,
        );
        this.worker.kick();
      },
      { failureOwner: 'front_desk' },
    );
    // Schedule publication, change and cancellation notices with old and new details (SPK-COMMS-005).
    this.registry.on<EventPayload<typeof EventChanged>>(
      EventChanged.type,
      'communications.schedule_change_notice',
      (event, ctx) => this.scheduleNotices.onEventChanged(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
    // SPK-COMMS-002: several events changed in one decision are one message per person.
    this.registry.on<EventPayload<typeof EventsChangedTogether>>(
      EventsChangedTogether.type,
      'communications.notify_events_changed_together',
      (event, ctx) => this.scheduleNotices.onEventsChangedTogether(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
    this.registry.on<EventPayload<typeof SchedulePublished>>(
      SchedulePublished.type,
      'communications.schedule_published_summary',
      (event, ctx) => this.scheduleNotices.onSchedulePublished(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
    // SPK-IAM-006 / SPK-AT-017: a lost grant re-evaluates protected notices still awaiting dispatch.
    this.registry.on<EventPayload<typeof IdentityEvents.accessGrantRevoked>>(
      IdentityEvents.accessGrantRevoked.type,
      'communications.reevaluate_revoked_grant',
      async (event, ctx) => {
        if (event.payload.permission !== 'receive_messages') return;
        await this.notifications.reevaluateRecipients(
          ctx.trx,
          event.organizationId,
          event.payload.actorPersonId,
          event.payload.subjectPersonId,
          event.correlationId,
        );
      },
      { failureOwner: 'front_desk' },
    );
    this.registry.on<EventPayload<typeof IdentityEvents.accessRestricted>>(
      IdentityEvents.accessRestricted.type,
      'communications.reevaluate_restricted_access',
      async (event, ctx) => {
        for (const actorPersonId of event.payload.actorPersonIds) {
          await this.notifications.reevaluateRecipients(
            ctx.trx,
            event.organizationId,
            actorPersonId,
            event.payload.subjectPersonId,
            event.correlationId,
          );
        }
      },
      { failureOwner: 'front_desk' },
    );
    // SPK-AT-025, SPK-IAM-006 (COM-01): a recovered account's devices receive nothing more. §4.12:
    // only the devices of the old sign-in, as of the relink instant (the event's occurredAt), not
    // one the recovered sign-in registered before this follow-up ran. This relies on identity
    // stamping occurredAt in the relink transaction and on synchronized API clocks
    // (PushDevicesService.revokeForAccount, README COM-01).
    this.registry.on<EventPayload<typeof IdentityEvents.accountRelinked>>(
      IdentityEvents.accountRelinked.type,
      'communications.revoke_push_on_relink',
      async (event, ctx) => {
        await this.pushDevices.revokeForAccount(
          ctx.trx,
          event.organizationId,
          event.payload.accountId,
          new Date(event.occurredAt),
          event.correlationId,
        );
      },
      { failureOwner: 'support_operator' },
    );
    // SPK-COMMS-004: notices sent before somebody could sign in reach their inbox when an account
    // is linked to them (an invitation or claim accepted, a recovered account).
    this.registry.on<EventPayload<typeof IdentityEvents.accountLinked>>(
      IdentityEvents.accountLinked.type,
      'communications.deliver_waiting_notices',
      async (event, ctx) => {
        await this.waitingNotices.deliverTo(
          ctx.trx,
          event.organizationId,
          event.payload.personId,
          event.correlationId,
        );
      },
      { failureOwner: 'support_operator' },
    );
    this.registry.on<EventPayload<typeof IdentityEvents.accountRelinked>>(
      IdentityEvents.accountRelinked.type,
      'communications.deliver_waiting_notices_on_relink',
      async (event, ctx) => {
        if (event.payload.personId === null) return;
        await this.waitingNotices.deliverTo(
          ctx.trx,
          event.organizationId,
          event.payload.personId,
          event.correlationId,
        );
      },
      { failureOwner: 'support_operator' },
    );
    // SPK-IAM-007 (COM-05): the survivor reads the merged person's rows; conflicts go to support.
    this.registry.on<EventPayload<typeof IdentityEvents.personsMerged>>(
      IdentityEvents.personsMerged.type,
      'communications.follow_person_merge',
      async (event, ctx) => {
        await this.mergeFollowUp.onPersonsMerged(ctx.trx, event);
        // What waited for the merged person's account is in the survivor's inbox, if they have one.
        await this.waitingNotices.onPersonsMerged(ctx.trx, event);
      },
      { failureOwner: 'support_operator' },
    );
    // SPK-COMMS-002 notices about competition facts (COM-03, COM-06; IF-22).
    // SPK-COMMS-010 (proposed amendment PA-12): a new message in a thread reaches the other side
    // as an in-app notice (and the inbox badge); the notice never holds the message's text.
    this.registry.on<EventPayload<typeof ThreadMessagePosted>>(
      ThreadMessagePosted.type,
      'communications.notify_thread_message',
      (event, ctx) => this.threadNotices.onMessagePosted(ctx.trx, event),
      { failureOwner: 'front_desk' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.teamInvitationCreated>>(
      CompetitionEvents.teamInvitationCreated.type,
      'communications.notify_team_invitation',
      (event, ctx) => this.competitionNotices.onTeamInvitationCreated(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof MatchEvents.resultPublished>>(
      MatchEvents.resultPublished.type,
      'communications.notify_result_published',
      (event, ctx) => this.competitionNotices.onResultPublished(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof MatchEvents.incidentReported>>(
      MatchEvents.incidentReported.type,
      'communications.notify_injury_report',
      (event, ctx) => this.competitionNotices.onIncidentReported(ctx.trx, event),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.availabilityRequested>>(
      CompetitionEvents.availabilityRequested.type,
      'communications.notify_availability_request',
      (event, ctx) => this.competitionNotices.onAvailabilityRequested(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof FieldEvents.resultReminderRequested>>(
      FieldEvents.resultReminderRequested.type,
      'communications.notify_result_reminder',
      (event, ctx) => this.competitionNotices.onResultReminderRequested(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    // SPK-AT-013: who is kept from playing, and for how long, reaches the player and the captains.
    this.registry.on<EventPayload<typeof MatchEvents.suspensionChanged>>(
      MatchEvents.suspensionChanged.type,
      'communications.notify_suspension',
      (event, ctx) => this.suspensionNotices.onSuspensionChanged(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    // SPK-RESULT-005: the captains hear that a dispute arrived, and what the league decided.
    this.registry.on<EventPayload<typeof MatchEvents.disputeSubmitted>>(
      MatchEvents.disputeSubmitted.type,
      'communications.notify_dispute_submitted',
      (event, ctx) => this.disputeNotices.onDisputeSubmitted(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof MatchEvents.disputeChanged>>(
      MatchEvents.disputeChanged.type,
      'communications.notify_dispute_decided',
      (event, ctx) => this.disputeNotices.onDisputeChanged(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    // SPK-COMP-006 (QA M-5, M-7): the captain and co-captains hear about a place offered to their
    // waiting team, about what became of the offer, and when the team joins or leaves the list.
    this.registry.on<EventPayload<typeof CompetitionEvents.teamPlaceOffered>>(
      CompetitionEvents.teamPlaceOffered.type,
      'communications.notify_team_place_offered',
      (event, ctx) => this.teamWaitingNotices.onTeamPlaceOffered(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.teamPlaceOfferResolved>>(
      CompetitionEvents.teamPlaceOfferResolved.type,
      'communications.notify_team_place_offer_resolved',
      (event, ctx) => this.teamWaitingNotices.onTeamPlaceOfferResolved(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.teamEntryStatusChanged>>(
      CompetitionEvents.teamEntryStatusChanged.type,
      'communications.notify_team_waiting_status',
      (event, ctx) => this.teamWaitingNotices.onTeamEntryStatusChanged(ctx.trx, event),
      { failureOwner: 'league_manager' },
    );
    // SPK-COMMS-009 (proposed amendment PA-05, capability message_sequences). A new season or a
    // published offering gets its message schedule from the sequences that apply (nothing while
    // the switch is off; one message per step and record, so a replay creates nothing twice).
    // The other four keep existing messages truthful: a moved date moves the due time and asks
    // for confirmation again, an archived record cancels what was not sent. None of them sends.
    this.registry.on<EventPayload<typeof CompetitionEvents.seasonCreated>>(
      CompetitionEvents.seasonCreated.type,
      'communications.schedule_season_messages',
      (event, ctx) =>
        this.messageSchedule.onSubjectEvent(
          ctx.trx,
          event.organizationId,
          { type: 'season', id: event.payload.seasonId },
          'materialize',
          event.correlationId,
        ),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CompetitionEvents.seasonUpdated>>(
      CompetitionEvents.seasonUpdated.type,
      'communications.follow_season_messages',
      (event, ctx) =>
        this.messageSchedule.onSubjectEvent(
          ctx.trx,
          event.organizationId,
          { type: 'season', id: event.payload.seasonId },
          'follow',
          event.correlationId,
        ),
      { failureOwner: 'league_manager' },
    );
    // The first game of a season is one of its anchor dates and placeholders.
    this.registry.on<EventPayload<typeof CompetitionEvents.fixtureChanged>>(
      CompetitionEvents.fixtureChanged.type,
      'communications.follow_season_first_game',
      (event, ctx) =>
        this.messageSchedule.onSubjectEvent(
          ctx.trx,
          event.organizationId,
          { type: 'season', id: event.payload.seasonId },
          'follow',
          event.correlationId,
        ),
      { failureOwner: 'league_manager' },
    );
    this.registry.on<EventPayload<typeof CatalogEvents.offeringPublished>>(
      CatalogEvents.offeringPublished.type,
      'communications.schedule_offering_messages',
      (event, ctx) =>
        this.messageSchedule.onSubjectEvent(
          ctx.trx,
          event.organizationId,
          { type: 'offering', id: event.payload.offeringId },
          'materialize',
          event.correlationId,
        ),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof CatalogEvents.offeringUpdated>>(
      CatalogEvents.offeringUpdated.type,
      'communications.follow_offering_messages',
      (event, ctx) =>
        this.messageSchedule.onSubjectEvent(
          ctx.trx,
          event.organizationId,
          { type: 'offering', id: event.payload.offeringId },
          'follow',
          event.correlationId,
        ),
      { failureOwner: 'program_manager' },
    );
    this.registry.on<EventPayload<typeof CatalogEvents.offeringArchived>>(
      CatalogEvents.offeringArchived.type,
      'communications.cancel_archived_offering_messages',
      (event, ctx) =>
        this.messageSchedule.onSubjectEvent(
          ctx.trx,
          event.organizationId,
          { type: 'offering', id: event.payload.offeringId },
          'follow',
          event.correlationId,
        ),
      { failureOwner: 'program_manager' },
    );
    // Provider receipts resolve accepted/unknown attempts; duplicates are ignored (SPK-COMMS-004).
    // The webhook route recorded the receipt itself, whatever the provider's own envelope was.
    for (const provider of WEBHOOK_PROVIDERS) {
      this.inbox.on(provider, 'communications.delivery_receipt', async (event, ctx) => {
        const receipt = DeliveryReceiptSchema.parse(event.payload);
        await this.worker.applyReceipt(ctx.trx, receipt, event.id, event.provider);
      });
    }
  }

  onModuleDestroy(): void {
    this.worker.stop();
  }
}
