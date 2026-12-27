import { Inject, Module, type OnModuleInit } from '@nestjs/common';
import {
  APP_CONFIG,
  type AppConfig,
  CLOCK,
  type Clock,
  INTEGRATION_REGISTRY,
  type IntegrationRegistryPort,
  PRINCIPAL_RESOLVER_IMPL,
  RELATIONSHIP_AUTHORITY_IMPL,
  moduleSettings,
  personalData,
} from '../../kernel';
import { AccessReviewsController } from './controllers/access-reviews.controller';
import { AccountsController } from './controllers/accounts.controller';
import { ClaimsController } from './controllers/claims.controller';
import { DuplicatesController } from './controllers/duplicates.controller';
import { EmergencyContactsController } from './controllers/emergency-contacts.controller';
import { HouseholdsController } from './controllers/households.controller';
import { InvitationsController } from './controllers/invitations.controller';
import { MeController } from './controllers/me.controller';
import { PeopleController } from './controllers/people.controller';
import { MyPrivacyController, PrivacyRequestsController } from './controllers/privacy.controller';
import { RelationshipsController } from './controllers/relationships.controller';
import { CareNotesController, StaffAccessController } from './controllers/staff-access.controller';
import {
  StaffDirectoryController,
  StaffMembershipsController,
} from './controllers/staff-memberships.controller';
import { WebSessionController } from './controllers/web-session.controller';
import {
  AUTHORITY_LOOKUP_PORT,
  PERSON_DIRECTORY_PORT,
  STAFF_DIRECTORY_PORT,
} from './identity.ports';
import { IdentitySettings } from './identity.settings';
import { OidcWebSignInProvider } from './providers/oidc-web-sign-in.provider';
import { WEB_SIGN_IN_PROVIDER, type WebSignInProviderPort } from './providers/web-sign-in.provider';
import { AccessReviewsService } from './services/access-reviews.service';
import { AccountsService } from './services/accounts.service';
import { AgreementsService } from './services/agreements.service';
import { AuthorityReadsService } from './services/authority-reads.service';
import { ClaimsService } from './services/claims.service';
import { CodeMailGauges } from './services/code-mail-gauges';
import { CodeMailsService } from './services/code-mails.service';
import { DuplicatesService } from './services/duplicates.service';
import { EmergencyContactsService } from './services/emergency-contacts.service';
import { HouseholdsService } from './services/households.service';
import { IdentityJobs } from './services/identity-jobs';
import { InvitationsService } from './services/invitations.service';
import { PeopleService } from './services/people.service';
import { PrivacyErasureService } from './services/privacy-erasure.service';
import { PrivacyRequestsService } from './services/privacy-requests.service';
import { PrincipalResolver } from './services/principal-resolver.service';
import { RelationshipAuthority } from './services/relationship-authority.service';
import { RelationshipsService } from './services/relationships.service';
import { StaffMembershipsService } from './services/staff-memberships.service';
import { CareNotesService } from './services/care-notes.service';
import { StaffAccessService } from './services/staff-access.service';
import { StaffSite } from './services/staff-site';
import { identityPersonalData } from './personal-data';

/**
 * IdentityModule (specification §3.1 SPK-IAM-001..007, §4.4 Identity, §4.5, §4.14).
 * Registers the kernel's principal resolver and relationship authority (both IMPL tokens through
 * useExisting), exposes ports other modules consume (person directory IF-09, authority lookup
 * IF-20/IF-46, staff directory) and its periodic jobs (ID-07, ID-08). See README.md.
 */
@Module({
  controllers: [
    PeopleController,
    AccountsController,
    HouseholdsController,
    RelationshipsController,
    InvitationsController,
    ClaimsController,
    StaffMembershipsController,
    StaffDirectoryController,
    AccessReviewsController,
    DuplicatesController,
    MeController,
    CareNotesController,
    EmergencyContactsController,
    StaffAccessController,
    MyPrivacyController,
    PrivacyRequestsController,
    WebSessionController,
  ],
  providers: [
    moduleSettings(IdentitySettings.module),
    personalData(identityPersonalData),
    CodeMailsService,
    CodeMailGauges,
    PeopleService,
    AccountsService,
    HouseholdsService,
    RelationshipsService,
    InvitationsService,
    ClaimsService,
    StaffMembershipsService,
    AccessReviewsService,
    CareNotesService,
    EmergencyContactsService,
    StaffAccessService,
    StaffSite,
    DuplicatesService,
    AuthorityReadsService,
    AgreementsService,
    PrivacyRequestsService,
    PrivacyErasureService,
    IdentityJobs,
    PrincipalResolver,
    RelationshipAuthority,
    {
      provide: WEB_SIGN_IN_PROVIDER,
      inject: [APP_CONFIG, CLOCK],
      // Asked by the browser session's routes only, which answer 404 while CUSTOMER_WEB is off.
      useFactory: (config: AppConfig, clock: Clock): WebSignInProviderPort =>
        new OidcWebSignInProvider(
          {
            issuer: config.AUTH_ISSUER,
            clientId: config.AUTH_CUSTOMER_WEB_CLIENT_ID ?? '',
            redirectUri: `${config.CUSTOMER_WEB_ORIGIN ?? ''}/sign-in`,
          },
          clock,
        ),
    },
    { provide: PRINCIPAL_RESOLVER_IMPL, useExisting: PrincipalResolver },
    { provide: RELATIONSHIP_AUTHORITY_IMPL, useExisting: RelationshipAuthority },
    { provide: PERSON_DIRECTORY_PORT, useExisting: PeopleService },
    { provide: AUTHORITY_LOOKUP_PORT, useExisting: RelationshipAuthority },
    { provide: STAFF_DIRECTORY_PORT, useExisting: StaffMembershipsService },
  ],
  exports: [
    CodeMailsService,
    PeopleService,
    AccountsService,
    HouseholdsService,
    RelationshipsService,
    InvitationsService,
    ClaimsService,
    StaffMembershipsService,
    AccessReviewsService,
    CareNotesService,
    EmergencyContactsService,
    StaffAccessService,
    StaffSite,
    DuplicatesService,
    AuthorityReadsService,
    PrincipalResolver,
    RelationshipAuthority,
    PRINCIPAL_RESOLVER_IMPL,
    RELATIONSHIP_AUTHORITY_IMPL,
    PERSON_DIRECTORY_PORT,
    AUTHORITY_LOOKUP_PORT,
    STAFF_DIRECTORY_PORT,
  ],
})
export class IdentityModule implements OnModuleInit {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(INTEGRATION_REGISTRY) private readonly integrations: IntegrationRegistryPort,
  ) {}

  onModuleInit(): void {
    if (!this.config.CUSTOMER_WEB) return;
    // §5.2, DEC-018, ADR-010: refused unless the identity decision is recorded.
    this.integrations.register({
      id: 'identity.web_sign_in',
      gate: 'identity',
      port: 'WEB_SIGN_IN_PROVIDER',
      adapter: { name: 'oidc-token-endpoint', kind: 'provider' },
      productionAllowed: true,
      scenarios: [],
      reconciliationOwner: null,
    });
  }
}
