import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  AccessControlWebhookBody,
  AttendanceQuery,
  AuthorizedCollectorsQuery,
  CollectorCheckBody,
  ParticipantCareFlagsQuery,
  ParticipantContactsQuery,
  ParticipantCareNotesQuery,
  CorrectAttendanceObservationBody,
  errors,
  ListOfflineSyncBatchesQuery,
  OccupancyQuery,
  OfflineSyncBody,
  RecordAttendanceObservationBody,
  RecordReleaseBody,
  SessionDaySheetQuery,
  TakeOccupancySnapshotBody,
  z,
  type ActivityAttendance,
  type AuthorizedCollectors,
  type CollectorCheck,
  type Occupancy,
  type OccupancySnapshot,
  type OfflineSyncBatch,
  type OfflineSyncBatchSummary,
  type ParticipantCareFlags,
  type ParticipantContactFlags,
  type ParticipantContacts,
  type ParticipantCareNotes,
  type Page,
  type Principal,
  type RecordedObservation,
  type RecordedRelease,
  type ReleaseRecord,
  type SessionDaySheet,
} from '@sportspark/contracts';
import type { Db } from '@sportspark/db';
import {
  APP_CONFIG,
  CurrentPrincipal,
  DATABASE,
  Idempotent,
  Inbox,
  MODULE_SETTINGS,
  NoRecordAuthority,
  Public,
  ZodBody,
  ZodParams,
  ZodQuery,
  ZodValidationPipe,
  type AppConfig,
} from '../../../kernel';
import { withPassReferenceHashed } from '../entry.shared';
import {
  FAKE_ACCESS_CONTROL_PROVIDER,
  FAKE_ACCESS_CONTROL_SIGNATURE_HEADER,
  FAKE_ACCESS_CONTROL_WEBHOOK_SECRET,
  FakeAccessControlProvider,
} from '../providers/fake-access-control.provider';
import type { EntrySettingsValue } from '../entry.settings';
import { AttendanceService } from '../services/attendance.service';
import { ParticipantCareService } from '../services/participant-care.service';
import { ParticipantContactsService } from '../services/participant-contacts.service';
import { OccupancyService } from '../services/occupancy.service';
import { OfflineSyncService } from '../services/offline-sync.service';
import { ReleasesService } from '../services/releases.service';
import { CorrelationId } from './correlation.decorator';

const IdParams = z.object({ id: z.uuid() });

/** Attendance observations (§4.8 POST /v1/attendance-observations, SPK-ENTRY-005). */
@Controller()
export class AttendanceController {
  constructor(
    private readonly attendance: AttendanceService,
    private readonly care: ParticipantCareService,
    private readonly contacts: ParticipantContactsService,
  ) {}

  /** S 2d: which participants have care notes, by kind (no text, nothing audited). */
  @Get('attendance/care-flags')
  careFlags(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ParticipantCareFlagsQuery) query: ParticipantCareFlagsQuery,
  ): Promise<ParticipantCareFlags> {
    return this.care.flags(principal, query);
  }

  /** S 2d: one participant's care notes for the assigned coach (every read audited, §4.14). */
  @Get('attendance/care-notes')
  careNotes(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ParticipantCareNotesQuery) query: ParticipantCareNotesQuery,
    @CorrelationId() correlationId: string,
  ): Promise<ParticipantCareNotes> {
    return this.care.notes(principal, query, correlationId);
  }

  /** §4.14: who to phone about one participant, on the activity's day (every read audited). */
  @Get('attendance/contacts')
  participantContacts(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ParticipantContactsQuery) query: ParticipantContactsQuery,
    @CorrelationId() correlationId: string,
  ): Promise<ParticipantContacts> {
    return this.contacts.read(principal, query, correlationId);
  }

  /** Which participants have an emergency contact, yes or no (no names, nothing audited). */
  @Get('attendance/contact-flags')
  contactFlags(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ParticipantCareFlagsQuery) query: ParticipantCareFlagsQuery,
  ): Promise<ParticipantContactFlags> {
    return this.contacts.flags(principal, query);
  }

  /** §4.15: one session's list for paper, on its day (desk staff; every read audited). */
  @Get('attendance/day-sheet')
  daySheet(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(SessionDaySheetQuery) query: SessionDaySheetQuery,
    @CorrelationId() correlationId: string,
  ): Promise<SessionDaySheet> {
    return this.contacts.daySheet(principal, query, correlationId);
  }

  @Post('attendance-observations')
  @Idempotent()
  record(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(RecordAttendanceObservationBody) body: RecordAttendanceObservationBody,
    @CorrelationId() correlationId: string,
  ): Promise<RecordedObservation> {
    return this.attendance.record(principal, body, correlationId);
  }

  @Post('attendance-observations/:id/corrections')
  @Idempotent()
  correct(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(CorrectAttendanceObservationBody) body: CorrectAttendanceObservationBody,
    @CorrelationId() correlationId: string,
  ): Promise<RecordedObservation> {
    return this.attendance.correct(principal, params.id, body, correlationId);
  }

  @Get('attendance')
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(AttendanceQuery) query: AttendanceQuery,
  ): Promise<ActivityAttendance> {
    return this.attendance.attendance(principal, query);
  }
}

/** Supervised release (§4.8 POST /v1/releases, SPK-ENTRY-007). */
@Controller('releases')
export class ReleasesController {
  constructor(private readonly releases: ReleasesService) {}

  @Post()
  @Idempotent()
  record(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(RecordReleaseBody) body: RecordReleaseBody,
    @CorrelationId() correlationId: string,
  ): Promise<RecordedRelease> {
    return this.releases.record(principal, body, correlationId);
  }

  /**
   * ENT-02 (SPK-ENTRY-007, SCR-W-09): identify the collecting adult by pass before a release. A
   * read-only check that records nothing, so it takes no idempotency key; the pass reference
   * travels in the body, never the URL.
   */
  @Post('collector-checks')
  @HttpCode(200)
  @NoRecordAuthority('A read-only check; records nothing')
  collectorCheck(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(CollectorCheckBody) body: CollectorCheckBody,
  ): Promise<CollectorCheck> {
    return this.releases.collectorCheck(principal, body);
  }

  /** S 3g (SPK-ENTRY-007): who may collect a participant of the activity now (names only). */
  @Get('authorized-collectors')
  authorizedCollectors(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(AuthorizedCollectorsQuery) query: AuthorizedCollectorsQuery,
  ): Promise<AuthorizedCollectors> {
    return this.releases.authorizedCollectors(principal, query);
  }

  @Get(':id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<ReleaseRecord> {
    return this.releases.get(principal, params.id);
  }
}

/** Offline synchronization (§4.15, SPK-AT-018). */
@Controller('offline-sync')
export class OfflineSyncController {
  constructor(private readonly sync: OfflineSyncService) {}

  @Post()
  @Idempotent()
  upload(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(OfflineSyncBody) body: OfflineSyncBody,
    @CorrelationId() correlationId: string,
  ): Promise<OfflineSyncBatch> {
    return this.sync.sync(principal, body, correlationId);
  }

  /** ENT-06: every device's batches at a facility, newest first (desk readers). */
  @Get()
  list(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(ListOfflineSyncBatchesQuery) query: ListOfflineSyncBatchesQuery,
  ): Promise<Page<OfflineSyncBatchSummary>> {
    return this.sync.list(principal, query);
  }

  /** ENT-01: a stored batch and its per-item outcomes (submitter or desk readers). */
  @Get(':id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<OfflineSyncBatch> {
    return this.sync.get(principal, params.id);
  }
}

/** Occupancy (SPK-ENTRY-008). */
@Controller('facilities')
export class OccupancyController {
  constructor(private readonly occupancy: OccupancyService) {}

  @Get(':id/occupancy')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodQuery(OccupancyQuery) query: OccupancyQuery,
  ): Promise<Occupancy> {
    return this.occupancy.get(principal, params.id, query);
  }

  @Post(':id/occupancy-snapshots')
  @Idempotent()
  snapshot(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(TakeOccupancySnapshotBody) body: TakeOccupancySnapshotBody,
    @CorrelationId() correlationId: string,
  ): Promise<OccupancySnapshot> {
    return this.occupancy.snapshot(principal, params.id, body, correlationId);
  }
}

const accessEventPipe = new ZodValidationPipe(AccessControlWebhookBody);

/**
 * Access hardware webhooks (§4.11 pattern, SPK-COND-004): authenticate the event, record it
 * durably and idempotently in the kernel inbox, and let the inbox worker apply it. Only the fake
 * provider exists until a hardware vendor is selected (DEC-023). Its signing secret is a published
 * test constant, so its events are accepted only outside production (like `/v1/dev/tokens` and the
 * fake messaging receipts): in production the endpoint answers NOT_FOUND and records nothing, so
 * no one who has read the source can record a facility arrival for any person (§4.11, §4.14,
 * §5.2).
 */
@Controller('webhooks/access-control')
export class AccessControlWebhooksController {
  constructor(
    private readonly inbox: Inbox,
    @Inject(DATABASE) private readonly db: Db,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MODULE_SETTINGS('entry')) private readonly settings: EntrySettingsValue,
  ) {}

  @Public()
  @Post(':provider')
  @HttpCode(202)
  async receive(
    @Param('provider') provider: string,
    @Body() raw: unknown,
    @Headers(FAKE_ACCESS_CONTROL_SIGNATURE_HEADER) signature: string | undefined,
  ): Promise<{ inboxEventId: string; duplicate: boolean }> {
    if (provider !== FAKE_ACCESS_CONTROL_PROVIDER || this.config.NODE_ENV === 'production') {
      throw errors.notFound('access control provider', provider);
    }
    // A host reachable from the internet signs with ENTRY_FAKE_WEBHOOK_SECRET (§4.14); the
    // published constant is only the developer default.
    const secret = this.settings.FAKE_WEBHOOK_SECRET ?? FAKE_ACCESS_CONTROL_WEBHOOK_SECRET;
    if (!FakeAccessControlProvider.verify(raw, signature, secret)) {
      throw errors.authenticationRequired('The webhook signature is invalid.');
    }
    // An access event, a device heartbeat or a command receipt (ENT-05, IF-38).
    const body: AccessControlWebhookBody = accessEventPipe.transform(raw);
    const organization = await this.db
      .selectFrom('organizations')
      .select('id')
      .where('id', '=', body.data.organizationId)
      .executeTakeFirst();
    if (!organization) throw errors.notFound('organization');
    const recorded = await this.inbox.record({
      provider,
      providerEventId: body.id,
      eventType: body.type,
      // §4.14: the inbox keeps the pass reference's hash, never the reference itself.
      payload: withPassReferenceHashed(body),
      organizationId: organization.id,
      signatureVerified: true,
    });
    return { inboxEventId: recorded.id, duplicate: recorded.duplicate };
  }
}
