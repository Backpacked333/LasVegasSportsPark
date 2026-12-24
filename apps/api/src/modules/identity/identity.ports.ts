import type { GrantPermissionValue, PersonColour, PersonKind, PersonStatus } from '@sportspark/db';
import type { StaffRole } from '@sportspark/contracts';
import type { Trx } from '../../kernel';

/**
 * Ports other modules consume. They receive minimal, non-sensitive person data; callers that
 * need to show a person to a user go through PeopleService.getPerson with their principal so
 * object-level authorization applies (§4.14).
 */
export const PERSON_DIRECTORY_PORT = Symbol('PERSON_DIRECTORY_PORT');
export const AUTHORITY_LOOKUP_PORT = Symbol('AUTHORITY_LOOKUP_PORT');
export const STAFF_DIRECTORY_PORT = Symbol('STAFF_DIRECTORY_PORT');

export interface PersonSummary {
  id: string;
  organizationId: string;
  kind: PersonKind;
  status: PersonStatus;
  /** ISO date (YYYY-MM-DD) or null; eligibility is evaluated from this, never from a stored age (§4.5). */
  dateOfBirth: string | null;
  /** When the person was merged, the survivor's id; otherwise the same id. */
  canonicalPersonId: string;
}

/** A person's name only (ID-01, IF-09): never date of birth, contacts or household (§4.14). */
export interface PersonDisplayName {
  personId: string;
  givenName: string;
  familyName: string;
  displayName: string;
  kind: PersonKind;
  /** The colour the family chose (SPK-IAM-008, Proposed; PA-21); null or absent when none. */
  colour?: PersonColour | null;
}

export interface PersonDirectoryPort {
  /** Returns the person in the organization or null (never throws for cross-organization ids). */
  findPerson(organizationId: string, personId: string, trx?: Trx): Promise<PersonSummary | null>;
  /** Follows person_merges so a module holding an old id reaches the surviving record. */
  resolveCanonicalPersonId(organizationId: string, personId: string, trx?: Trx): Promise<string>;
  /**
   * Names of the given people (ID-01, IF-09), keyed by person id; other-organization and unknown
   * ids are omitted. Reads through `trx ?? currentTransaction() ?? db`. Callers authorize their
   * context first: this is a lookup, not an authorization.
   */
  displayNames(
    organizationId: string,
    personIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, PersonDisplayName>>;
  /**
   * `[canonical, ...every person merged into it, transitively]` for `personId` (ID-01, IF-09,
   * SPK-IAM-007): modules holding immutable facts read a survivor's history with it instead of
   * rewriting rows. [] for an unknown or other-organization id.
   */
  personIdsResolvingTo(organizationId: string, personId: string, trx?: Trx): Promise<string[]>;
  /**
   * `personIdsResolvingTo` for many people in one read (R4-CARRY-01, §4.12): each given id maps to
   * exactly the array `personIdsResolvingTo` returns for it, [] for an unknown, malformed or
   * other-organization id, so a caller evaluating a roster reads merge history once, not per player.
   */
  personIdsResolvingToMany(
    organizationId: string,
    personIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, string[]>>;
}

/**
 * The surviving record of each of these people (SPK-IAM-007): the one a list names, so that somebody
 * whose duplicate was merged is on it once, as the record that signs, pays and checks in. An id that
 * identity does not know stays as it is.
 */
export async function survivingPersonIds(
  people: Pick<PersonDirectoryPort, 'personIdsResolvingToMany'>,
  organizationId: string,
  personIds: readonly string[],
  trx?: Trx,
): Promise<(personId: string) => string> {
  const resolving = await people.personIdsResolvingToMany(organizationId, personIds, trx);
  return (personId) => resolving.get(personId)?.[0] ?? personId;
}

/**
 * Every id the rows about each of these people may carry (SPK-IAM-007: a merge rewrites no row): the
 * surviving record first, then the records merged into it. Whoever finds a person on a list by the
 * surviving id reads and guards their facts by all of these. An id identity does not know stands
 * alone.
 */
export async function personRecordIds(
  people: Pick<PersonDirectoryPort, 'personIdsResolvingToMany'>,
  organizationId: string,
  personIds: readonly string[],
  trx?: Trx,
): Promise<(personId: string) => string[]> {
  const resolving = await people.personIdsResolvingToMany(organizationId, personIds, trx);
  return (personId) => {
    const ids = resolving.get(personId) ?? [];
    return ids.length > 0 ? ids : [personId];
  };
}

/** The grant behind an authority answer (ID-09, IF-46). */
export interface EffectiveGrant {
  grantId: string;
  relationshipId: string;
  source: string;
  effectiveFrom: string;
  effectiveTo: string | null;
}

export interface AuthorityLookupPort {
  /** Current, effective permission check (same rule as the kernel relationship authority). */
  hasPermission(
    organizationId: string,
    actorPersonId: string,
    subjectPersonId: string,
    permission: GrantPermissionValue,
    trx?: Trx,
  ): Promise<boolean>;
  /**
   * Whether the permission was effective at a past instant `asOf` (SPK-AT-018 "stale authority is
   * not asserted", SPK-ENTRY-007): the grant and its relationship inside their effective dates,
   * not yet revoked or ended, and under no suspension in force at that instant (from the
   * append-only suspension history). It answers "was it held then", never "is it held now": a
   * caller asserting authority at a recorded time also needs `hasPermission`.
   */
  hasPermissionAt(
    organizationId: string,
    actorPersonId: string,
    subjectPersonId: string,
    permission: GrantPermissionValue,
    asOf: Date,
    trx?: Trx,
  ): Promise<boolean>;
  /** People who currently hold the permission over the subject (e.g. message recipients, SPK-COMMS-003). */
  actorsWithPermission(
    organizationId: string,
    subjectPersonId: string,
    permission: GrantPermissionValue,
    trx?: Trx,
  ): Promise<string[]>;
  /**
   * The grant that makes `hasPermission` true at `at` (ID-09, IF-46), with the same effectivity
   * rule (unrevoked, unsuspended, effective at `at`, active relationship); the one with the latest
   * effectiveFrom when several apply; null whenever `hasPermission` would answer false.
   */
  effectiveGrant(
    organizationId: string,
    actorPersonId: string,
    subjectPersonId: string,
    permission: GrantPermissionValue,
    at: Date,
    trx?: Trx,
  ): Promise<EffectiveGrant | null>;
}

export interface StaffDirectoryPort {
  /** Persons holding the role right now, optionally limited to a facility scope. */
  staffWithRole(
    organizationId: string,
    role: StaffRole,
    facilityId?: string | null,
    trx?: Trx,
  ): Promise<string[]>;
}
