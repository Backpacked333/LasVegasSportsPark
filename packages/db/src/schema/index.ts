import type { CoreTables } from './core';
import type { AutomationTables } from './automation';
import type { CatalogExtrasTables } from './catalog-extras';
import type { CatalogWaiversTables } from './catalog-waivers';
import type { CatalogTables } from './catalog';
import type { CommunicationsNotificationSettingsTables } from './communications-notification-settings';
import type { CommunicationsSequencesTables } from './communications-sequences';
import type { CommunicationsThreadsTables } from './communications-threads';
import type { CommunicationsTables } from './communications';
import type { CompetitionFieldTables } from './competition-field';
import type { CompetitionInjuriesTables } from './competition-injuries';
import type { CompetitionLineupsTables } from './competition-lineups';
import type { CompetitionMatchesTables } from './competition-matches';
import type { CompetitionTables } from './competition';
import type { EnrollmentExtrasTables } from './enrollment-extras';
import type { EnrollmentPackageGTables } from './enrollment-package-g';
import type { EnrollmentRostersTables } from './enrollment-rosters';
import type { EnrollmentTables } from './enrollment';
import type { EntryTables } from './entry';
import type { FacilitiesFieldPrepTables } from './facilities-field-prep';
import type { FacilitiesWayfindingTables } from './facilities-wayfinding';
import type { FacilitiesTables } from './facilities';
import type { FinanceAccountingTables } from './finance-accounting';
import type { FinanceMoneyDocumentsTables } from './finance-money-documents';
import type { FinancePaymentMethodsTables } from './finance-payment-methods';
import type { FinancePosTables } from './finance-pos';
import type { FinanceTables } from './finance';
import type { IdentityPrivacyTables } from './identity-privacy';
import type { IdentityTables } from './identity';
import type { MigrationTables } from './migration';
import type { ReportingTables } from './reporting';
import type { SchedulingTables } from './scheduling';
import type { SupportTables } from './support';
import type { WorkforceTables } from './workforce';

export * from './core';
export * from './automation';
export * from './catalog-extras';
export * from './catalog-waivers';
export * from './catalog';
export * from './communications-notification-settings';
export * from './communications-sequences';
export * from './communications-threads';
export * from './communications';
export * from './competition-field';
export * from './competition-injuries';
export * from './competition-lineups';
export * from './competition-matches';
export * from './competition';
export * from './enrollment-extras';
export * from './enrollment-package-g';
export * from './enrollment-rosters';
export * from './enrollment';
export * from './entry';
export * from './facilities-field-prep';
export * from './facilities-wayfinding';
export * from './facilities';
export * from './finance-accounting';
export * from './finance-money-documents';
export * from './finance-payment-methods';
export * from './finance-pos';
export * from './finance';
export * from './identity-privacy';
export * from './identity';
export * from './migration';
export * from './reporting';
export * from './scheduling';
export * from './support';
export * from './workforce';

/**
 * The complete database type. Each module contributes its own table interfaces from
 * `./<module>.ts`; run `node scripts/regenerate-registrations.mjs` after adding one.
 */
export interface Database
  extends
    CoreTables,
    AutomationTables,
    CatalogExtrasTables,
    CatalogWaiversTables,
    CatalogTables,
    CommunicationsNotificationSettingsTables,
    CommunicationsSequencesTables,
    CommunicationsThreadsTables,
    CommunicationsTables,
    CompetitionFieldTables,
    CompetitionInjuriesTables,
    CompetitionLineupsTables,
    CompetitionMatchesTables,
    CompetitionTables,
    EnrollmentExtrasTables,
    EnrollmentPackageGTables,
    EnrollmentRostersTables,
    EnrollmentTables,
    EntryTables,
    FacilitiesFieldPrepTables,
    FacilitiesWayfindingTables,
    FacilitiesTables,
    FinanceAccountingTables,
    FinanceMoneyDocumentsTables,
    FinancePaymentMethodsTables,
    FinancePosTables,
    FinanceTables,
    IdentityPrivacyTables,
    IdentityTables,
    MigrationTables,
    ReportingTables,
    SchedulingTables,
    SupportTables,
    WorkforceTables {}
