import {
  Global,
  Inject,
  Module,
  type DynamicModule,
  type OnModuleInit,
  type Provider,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, ModuleRef } from '@nestjs/core';
import type { Db } from '@sportspark/db';
import { AuditLogService, AuditReader } from './audit/audit-reader';
import { AuditWriter } from './audit/audit.writer';
import { AuthGuard } from './auth/auth.guard';
import type { IdentityProviderPort, VerifiedIdentity } from './auth/identity-provider.port';
import { LocalJwtIdentityProvider } from './auth/local-jwt.identity-provider';
import { OidcJwksIdentityProvider } from './auth/oidc-jwks.identity-provider';
import type { PrincipalResolverPort } from './auth/principal-resolver.port';
import {
  denyAllRelationshipAuthority,
  denyAllTeamAuthority,
  type RelationshipAuthorityPort,
  type TeamAuthorityPort,
} from './authorization/authorization.port';
import { AuthorizationService } from './authorization/authorization.service';
import { MePermissionsService } from './authorization/me-permissions.service';
import {
  RECORD_AUTHORITY_IMPL,
  RECORD_AUTHORITY_PORT,
  sportsparkAuthoritative,
  type RecordAuthorityPort,
} from './authorization/record-authority.port';
import { CapabilityService } from './capabilities/capability.service';
import { clockFor } from './clock';
import { loadConfig, type AppConfig } from './config';
import { DatabaseLifecycle, databaseProvider } from './database/database.provider';
import { UnitOfWork } from './database/unit-of-work';
import {
  AdminController,
  AuditController,
  FacilitiesController,
  MePermissionsController,
  OrganizationController,
} from './core/core.controllers';
import { OrganizationSettingsService } from './core/organization-settings.service';
import { OperationalExceptions } from './exceptions/operational-exceptions.service';
import { FacilityDirectory } from './facilities/facility-directory';
import { FacilitySettingsService } from './facilities/facility-settings.service';
import { HealthController } from './health/health.controller';
import { ClientReportCounter } from './client-reports/client-report-counter';
import { ClientReportsController } from './client-reports/client-reports.controller';
import { ReadinessState } from './health/readiness-state';
import { MetricsController } from './metrics/metrics.controller';
import { MetricsSnapshotService } from './metrics/metrics-snapshot.service';
import { ModuleGauges } from './metrics/module-gauges';
import { DomainExceptionFilter } from './http/domain-exception.filter';
import { IdempotencySweeper } from './http/idempotency-sweeper';
import { IdempotencyInterceptor } from './http/idempotency.interceptor';
import { RateLimitGuard, RateLimits, rateLimiterProvider } from './http/rate-limit';
import { Inbox } from './inbox/inbox';
import { INTEGRATION_REGISTRY, IntegrationRegistry } from './integrations/integration-registry';
import { PeriodicJobRegistry, PeriodicJobRunner } from './jobs/periodic-jobs';
import { lazyPort } from './lazy-port';
import { OperationsController } from './operations/operations.controller';
import { OperationsService } from './operations/operations.service';
import { EventHandlerRegistry } from './outbox/event-handler.registry';
import { PersonalDataRegistry } from './privacy/personal-data.registry';
import { DeadLetters } from './outbox/dead-letters';
import { DeadLettersController } from './outbox/dead-letters.controller';
import { Outbox } from './outbox/outbox';
import { OutboxHistory } from './outbox/outbox-history';
import { OutboxDispatcher } from './outbox/outbox-dispatcher';
import { BackgroundWorkers } from './workers/background-workers';
import { ClientCompatibilityGuard } from './http/client-compatibility.guard';
import { RecoveryController } from './recovery/recovery.controller';
import { RecoveryChecks, RecoveryMode } from './recovery/recovery-mode.service';
import { RecoveryGuard } from './recovery/recovery.guard';
import {
  APP_CONFIG,
  CLOCK,
  DATABASE,
  IDENTITY_PROVIDER,
  PRINCIPAL_RESOLVER_PORT,
  RELATIONSHIP_AUTHORITY_PORT,
  TEAM_AUTHORITY_PORT,
} from './tokens';

/**
 * Implementation tokens: modules register these (identity registers the principal resolver and
 * relationship authority; competition registers team authority). The kernel resolves them lazily
 * through ModuleRef so there are no import cycles, and falls back to deny-all when absent.
 */
export const PRINCIPAL_RESOLVER_IMPL = Symbol('PRINCIPAL_RESOLVER_IMPL');
export const RELATIONSHIP_AUTHORITY_IMPL = Symbol('RELATIONSHIP_AUTHORITY_IMPL');
export const TEAM_AUTHORITY_IMPL = Symbol('TEAM_AUTHORITY_IMPL');

/** The kernel's own controllers (route facts read them without building the module, K-02). */
export const KERNEL_CONTROLLERS = [
  HealthController,
  MetricsController,
  ClientReportsController,
  OperationsController,
  RecoveryController,
  FacilitiesController,
  MePermissionsController,
  OrganizationController,
  AdminController,
  AuditController,
  DeadLettersController,
];

export interface KernelModuleOptions {
  config?: AppConfig;
  /** Pre-opened database (tests). When omitted the kernel opens one from configuration. */
  database?: Db;
  identityProvider?: IdentityProviderPort;
}

@Global()
@Module({})
export class KernelModule implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly workers: BackgroundWorkers,
    private readonly periodicJobs: PeriodicJobRunner,
    private readonly integrations: IntegrationRegistry,
  ) {}

  onModuleInit(): void {
    // K-06: every periodic job runs in the worker process only (worker.ts startAll()).
    this.workers.register(this.periodicJobs);
    // K-09: the local identity adapter, development and tests only (§5.2, DEC-018).
    if (this.config.AUTH_MODE === 'local') {
      this.integrations.register({
        id: 'kernel.identity_provider',
        gate: 'identity',
        port: 'IDENTITY_PROVIDER',
        adapter: { name: 'local-hs256', kind: 'local' },
        productionAllowed: false,
        scenarios: [],
        reconciliationOwner: null,
      });
    } else {
      // §5.2, DEC-018: the managed identity adapter; refused unless the decision is recorded.
      this.integrations.register({
        id: 'kernel.identity_provider',
        gate: 'identity',
        port: 'IDENTITY_PROVIDER',
        adapter: { name: 'oidc-jwks', kind: 'provider' },
        productionAllowed: true,
        scenarios: [],
        reconciliationOwner: null,
      });
    }
  }

  static forRoot(options: KernelModuleOptions = {}): DynamicModule {
    const config = options.config ?? loadConfig();
    const providers: Provider[] = [
      { provide: APP_CONFIG, useValue: config },
      options.database ? { provide: DATABASE, useValue: options.database } : databaseProvider,
      DatabaseLifecycle,
      ReadinessState,
      MetricsSnapshotService,
      ClientReportCounter,
      ModuleGauges,
      // Real time, or moved by SPORTSPARK_DEMO_TIME_SHIFT_MS for a demo (refused in production).
      { provide: CLOCK, useValue: clockFor(config) },
      {
        provide: IDENTITY_PROVIDER,
        useFactory: (): IdentityProviderPort => {
          if (options.identityProvider) return options.identityProvider;
          if (config.AUTH_MODE === 'local') return new LocalJwtIdentityProvider(config);
          // §5.2, DEC-018: the integration register admits this adapter only when the identity
          // gate's decision is named in PROVIDER_DECISIONS (KernelModule.onModuleInit).
          return new OidcJwksIdentityProvider(config);
        },
      },
      {
        provide: PRINCIPAL_RESOLVER_PORT,
        inject: [ModuleRef],
        useFactory: (moduleRef: ModuleRef): PrincipalResolverPort =>
          lazyPort<PrincipalResolverPort>(
            moduleRef,
            PRINCIPAL_RESOLVER_IMPL,
            { resolve: async (_identity: VerifiedIdentity) => null },
            'no PRINCIPAL_RESOLVER_IMPL registered: every bearer token resolves to no principal',
          ),
      },
      {
        provide: RELATIONSHIP_AUTHORITY_PORT,
        inject: [ModuleRef],
        useFactory: (moduleRef: ModuleRef): RelationshipAuthorityPort =>
          lazyPort(
            moduleRef,
            RELATIONSHIP_AUTHORITY_IMPL,
            denyAllRelationshipAuthority,
            'no RELATIONSHIP_AUTHORITY_IMPL registered: relationship permissions deny all',
          ),
      },
      {
        provide: TEAM_AUTHORITY_PORT,
        inject: [ModuleRef],
        useFactory: (moduleRef: ModuleRef): TeamAuthorityPort =>
          lazyPort(
            moduleRef,
            TEAM_AUTHORITY_IMPL,
            denyAllTeamAuthority,
            'no TEAM_AUTHORITY_IMPL registered: team roles deny all',
          ),
      },
      {
        // K-11, IF-42: the migration module registers RECORD_AUTHORITY_IMPL; without it SportsPark
        // is authoritative and nothing is refused.
        provide: RECORD_AUTHORITY_PORT,
        inject: [ModuleRef],
        useFactory: (moduleRef: ModuleRef): RecordAuthorityPort =>
          lazyPort(moduleRef, RECORD_AUTHORITY_IMPL, sportsparkAuthoritative, null),
      },
      UnitOfWork,
      AuthorizationService,
      AuditWriter,
      AuditReader,
      AuditLogService,
      FacilityDirectory,
      FacilitySettingsService,
      CapabilityService,
      OrganizationSettingsService,
      MePermissionsService,
      IntegrationRegistry,
      { provide: INTEGRATION_REGISTRY, useExisting: IntegrationRegistry },
      OutboxHistory,
      PeriodicJobRegistry,
      PeriodicJobRunner,
      EventHandlerRegistry,
      PersonalDataRegistry,
      Outbox,
      DeadLetters,
      OperationalExceptions,
      OutboxDispatcher,
      Inbox,
      OperationsService,
      IdempotencySweeper,
      BackgroundWorkers,
      RecoveryChecks,
      RecoveryMode,
      rateLimiterProvider,
      RateLimits,
      // Global guards run in this order: rate limits (§4.14, before authentication so a stranger
      // cannot guess at speed), authentication, client compatibility (SPK-AT-027, after
      // authentication so an unauthenticated old client still gets 401), recovery (SPK-AT-028).
      { provide: APP_GUARD, useClass: RateLimitGuard },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: ClientCompatibilityGuard },
      { provide: APP_GUARD, useClass: RecoveryGuard },
      { provide: APP_INTERCEPTOR, useClass: IdempotencyInterceptor },
      { provide: APP_FILTER, useClass: DomainExceptionFilter },
    ];
    return {
      module: KernelModule,
      providers,
      controllers: KERNEL_CONTROLLERS,
      exports: [
        APP_CONFIG,
        DATABASE,
        CLOCK,
        IDENTITY_PROVIDER,
        PRINCIPAL_RESOLVER_PORT,
        RELATIONSHIP_AUTHORITY_PORT,
        TEAM_AUTHORITY_PORT,
        RECORD_AUTHORITY_PORT,
        UnitOfWork,
        AuthorizationService,
        AuditWriter,
        AuditReader,
        FacilityDirectory,
        CapabilityService,
        OrganizationSettingsService,
        IntegrationRegistry,
        INTEGRATION_REGISTRY,
        OutboxHistory,
        PeriodicJobRegistry,
        PeriodicJobRunner,
        EventHandlerRegistry,
        PersonalDataRegistry,
        Outbox,
        OperationalExceptions,
        OutboxDispatcher,
        Inbox,
        OperationsService,
        IdempotencySweeper,
        BackgroundWorkers,
        RecoveryChecks,
        RecoveryMode,
        RateLimits,
        ReadinessState,
        MetricsSnapshotService,
        ModuleGauges,
      ],
    };
  }
}
