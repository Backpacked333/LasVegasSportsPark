import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  errors,
  newId,
  z,
  type AddContactPointInput,
  type ContactPoint,
  type ContactPointRemoved,
  type CreateOwnPersonInput,
  type CreatePersonInput,
  type ImportProvenance,
  type MakePrimaryContactPointInput,
  type MakePrimaryContactPointResponse,
  type Page,
  type PersonDetail,
  type PersonName,
  type PersonSearchResult,
  type Principal,
  type RemoveContactPointInput,
  type SearchPeopleQueryInput,
  type UpdatePersonInput,
  type UpdatePersonResponse,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db, type PersonSource } from '@sportspark/db';
import { sql, type SqlBool } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  DATABASE,
  Outbox,
  RECORD_AUTHORITY_PORT,
  UnitOfWork,
  assertExpectedRevision,
  assertImportPrincipal,
  ensureUpdated,
  importContentMismatch,
  snapshotActor,
  executorFor,
  type Clock,
  type RecordAuthorityPort,
  type Trx,
  type VerifiedIdentity,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { runInTransaction } from '../identity.transaction-context';
import { IdentityEvents } from '../identity.events';
import type { PersonDirectoryPort, PersonDisplayName, PersonSummary } from '../identity.ports';
import {
  assertKindMatchesDateOfBirth,
  canonicalPersonIdOf,
  displayNameOf,
  escapeLike,
  isUuid,
  lockPersonsForShare,
  maskContactValue,
  normalizeContactValue,
  personColumns,
  requireStaffLoginAuthority,
  staffAuthorityApplies,
  toContactPoint,
  toPerson,
  type PersonRow,
} from '../identity.shared';

/** IF-40 (K-13): the migration import creates a person with a stable id, create-if-absent. */
export interface CreatePersonOptions {
  importProvenance?: ImportProvenance;
}

/** Bound on the merge chain walked by the directory reads (merges are rare; chains are short). */
const MAX_MERGE_DEPTH = 32;
/** The bound of `canonicalPersonIdOf`'s walk up a merge chain. */
const MAX_CANONICAL_HOPS = 16;

const SearchCursor = z.object({ f: z.string(), g: z.string(), id: z.uuid() });

/**
 * ID-02: a search term that is an exact email address or phone number (never a prefix). One phone
 * number is kept as it was entered, with or without its country code, so a North American number is
 * looked for in each of the ways it can be written.
 */
export function contactTerm(term: string): { kind: 'email' | 'phone'; values: string[] } | null {
  if (term.includes('@')) return { kind: 'email', values: [normalizeContactValue('email', term)] };
  if (/^\+?[\d\s().-]+$/.test(term) && term.replace(/\D/g, '').length >= 7) {
    const digits = term.replace(/\D/g, '');
    const national =
      digits.length === 10 ? digits : /^1\d{10}$/.test(digits) ? digits.slice(1) : null;
    return {
      kind: 'phone',
      values: [
        ...new Set([
          normalizeContactValue('phone', term),
          ...(national ? [national, `1${national}`, `+1${national}`] : []),
        ]),
      ],
    };
  }
  return null;
}

/** Duplicate detection score for an exact name + date-of-birth match (SPK-IAM-007). */
const DUPLICATE_SCORE_NAME_DOB = 80;
const DUPLICATE_SCORE_VERIFIED_CONTACT = 70;

/**
 * The contact points an identity provider's token proves (OpenID Connect standard claims), each
 * primary for its kind. `verified` is true only when the provider says so; the claims are never
 * read from a request body.
 */
export function verifiedContactClaims(identity: VerifiedIdentity): AddContactPointInput[] {
  const { email, email_verified, phone_number, phone_number_verified } = identity.claims;
  const contacts: AddContactPointInput[] = [];
  const add = (kind: 'email' | 'phone', claim: unknown, verified: boolean) => {
    if (typeof claim !== 'string') return;
    const value = normalizeContactValue(kind, claim);
    // The bounds of `contact_points.value`: an unusable claim is left out, never a failed command.
    if (value.length < 3 || value.length > 320) return;
    contacts.push({ kind, value, isPrimary: true, verified });
  };
  add('email', email, email_verified === true);
  add('phone', phone_number, phone_number_verified === true);
  return contacts;
}

/**
 * Persons and contact points (SPK-IAM-001/002/007). A person is never an account, a household or
 * a relationship; this service only records who exists. `createOwnPerson` is the one command here
 * that links an account, and it takes that account from the authenticated principal, never from
 * the request. Reads are object-level authorized against the real subject so a stranger receives
 * NOT_FOUND, never confirmation (§4.10).
 */
@Injectable()
export class PeopleService implements PersonDirectoryPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    @Inject(RECORD_AUTHORITY_PORT) private readonly recordAuthority: RecordAuthorityPort,
  ) {}

  /**
   * IF-40's name for `createPerson` (the migration import calls it with `{ importProvenance }`).
   */
  create(
    principal: Principal,
    input: CreatePersonInput,
    correlationId: string | null,
    options: CreatePersonOptions = {},
  ): Promise<PersonDetail> {
    return this.createPerson(principal, input, correlationId, options);
  }

  /**
   * POST /v1/people (staff, or a self-service adult's child record) and, in process only, the
   * migration import (ID-01, IF-40): with `importProvenance` the caller must be that batch's
   * import principal (`assertImportPrincipal`, ACCESS_DENIED otherwise), the person is created
   * with `id = recordId` and source `import`, and a second call with the same record and content
   * returns the existing person with no audit, outbox or detection (different content is
   * RESOURCE_CONFLICT `IMPORT_CONTENT_MISMATCH`). The command joins the caller's unit of work.
   * The HTTP body cannot ask for source `import`.
   */
  async createPerson(
    principal: Principal,
    input: CreatePersonInput,
    correlationId: string | null,
    options: CreatePersonOptions = {},
  ): Promise<PersonDetail> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    const now = this.clock.now();
    assertKindMatchesDateOfBirth(input.kind, input.dateOfBirth, now);

    const provenance = options.importProvenance;
    let source: PersonSource = 'staff';
    let createdByPersonId: string | null = null;
    if (provenance) {
      assertImportPrincipal(principal, provenance);
      source = 'import';
    } else if (
      !(await staffAuthorityApplies(
        this.authorization,
        principal,
        IdentityActions.createPerson,
        organizationId,
      ))
    ) {
      // Self-service: an adult may create a child record they will be guardian of. This is open
      // to any person, including a staff member whose roles do not cover creating people (a coach
      // who is also a parent, SPK-IAM acceptance example 3). Guardian verification policy is an
      // operator decision (§6.6); the default allows this.
      if (input.kind !== 'child') {
        throw errors.accessDenied(
          'Customers may only create child records for themselves to manage.',
        );
      }
      if (input.contactPoints.some((c) => c.verified)) {
        throw errors.accessDenied('Only staff may record a contact point as verified.');
      }
      if (!principal.personId) {
        throw errors.accessDenied('Link your account to a person before creating records.');
      }
      const actor = await this.loadPerson(this.db, organizationId, principal.personId);
      if (!actor || actor.status !== 'active' || actor.kind !== 'adult') {
        throw errors.accessDenied('Only an active adult may create child records.');
      }
      await this.authorization.require(principal, IdentityActions.createChildSelfService, {
        type: 'person',
        organizationId,
        subjectPersonIds: [principal.personId],
      });
      source = 'self_service';
      createdByPersonId = principal.personId;
    }

    const id = provenance?.recordId ?? newId();
    return runInTransaction(this.uow, async ({ trx }) => {
      if (provenance) {
        const existing = await trx
          .selectFrom('persons')
          .select(personColumns)
          .where('persons.id', '=', id)
          .executeTakeFirst();
        if (existing) {
          await this.assertSameImport(
            trx,
            organizationId,
            existing as PersonRow,
            input,
            provenance,
          );
          return this.detail(trx, organizationId, id);
        }
      }
      // SPK-IAM-008 (proposed amendment PA-21): a chosen colour is a new commitment of the rule.
      if (input.colour) await this.capabilities.require(organizationId, 'person_colours', trx);
      await trx
        .insertInto('persons')
        .values({
          id,
          organization_id: organizationId,
          kind: input.kind,
          given_name: input.givenName,
          family_name: input.familyName,
          date_of_birth: input.dateOfBirth ?? null,
          source,
          created_by: json(snapshotActor(principal)),
          created_by_person_id: createdByPersonId,
          merged_into_person_id: null,
          colour: input.colour ?? null,
        })
        .execute();
      for (const contact of input.contactPoints) {
        await this.insertContactPoint(trx, organizationId, id, contact);
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.createPerson.id,
        targetType: 'person',
        targetId: id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          kind: input.kind,
          source,
          ...(input.contactPoints.length > 0
            ? {
                contactPoints: input.contactPoints.map((c) => ({
                  kind: c.kind,
                  verified: c.verified,
                })),
              }
            : {}),
          ...(provenance
            ? { importBatchId: provenance.batchId, importExternalKey: provenance.externalKey }
            : {}),
        },
      });
      await this.outbox.enqueue(trx, IdentityEvents.personCreated, {
        organizationId,
        aggregateType: 'person',
        aggregateId: id,
        payload: { personId: id, kind: input.kind, source },
        correlationId,
      });
      await this.detectDuplicates(trx, principal, organizationId, id, correlationId);
      return this.detail(trx, organizationId, id);
    });
  }

  /**
   * POST /v1/me/person (SPK-IAM-001, SPK-IAM-002, SPK-IAM-007, §4.9; SCR-C-01): the holder of an
   * account that is linked to no person creates their own adult record, and the account is linked
   * to it in the same transaction. Nothing else is granted: the new person holds no relationship
   * and no grant over anyone, joins no household and holds no staff membership.
   *
   * Authority is the account itself (it has no person for `allowSelf` to compare), so the rule is
   * structural: a signed-in customer's own account row, read and locked by the principal's ids,
   * active and with no person. The date of birth must be an adult's (`ADULT_AGE_YEARS`; a child
   * never holds an account's authority). While the legacy system is the writer of persons or of
   * accounts nothing is created (§5.6, §4.7 invariant 11): the command writes both, so it asserts
   * both, for in-process callers as well as the route.
   *
   * Contact points come only from the identity provider's verified token, never from the body:
   * the OpenID Connect claims `email` with `email_verified`, and `phone_number` with
   * `phone_number_verified`. A claim the provider did not mark verified is recorded unverified.
   * When a verified claim already identifies another person (staff verified the same address on a
   * record made at the desk), nothing is created: the answer is RESOURCE_CONFLICT with
   * `resolution: claim_existing_record`, so no second participant exists (SPK-IAM-002). Matching
   * the provider's verified contact to that record automatically is a guardian-verification policy
   * (§6.6, DEC-004) and is not done. Other likenesses (same name and date of birth, a shared
   * verified contact that is not a primary one) become duplicate candidates for staff review; the
   * answer never mentions them.
   */
  async createOwnPerson(
    principal: Principal,
    identity: VerifiedIdentity,
    input: CreateOwnPersonInput,
    correlationId: string | null,
  ): Promise<PersonDetail> {
    const organizationId = principal.organizationId;
    const accountId = principal.accountId;
    if (!organizationId || !accountId) throw errors.authenticationRequired();
    if (principal.kind !== 'customer') {
      throw errors.accessDenied('Only a customer account with no record creates its own record.');
    }
    const now = this.clock.now();
    assertKindMatchesDateOfBirth('adult', input.dateOfBirth, now);
    const contacts = verifiedContactClaims(identity);
    const id = newId();
    return runInTransaction(this.uow, async ({ trx }) => {
      // §4.9: locked, so two requests for one account create one person, and a claim accepted at
      // the same moment (`ClaimsService.accept`) links it or fails, never both.
      const account = await trx
        .selectFrom('accounts')
        .select(['id', 'person_id', 'revision'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', accountId)
        .where('status', '=', 'active')
        .forUpdate()
        .executeTakeFirst();
      if (!account) throw errors.authenticationRequired('No active account matches this token.');
      if (account.person_id !== null) {
        throw errors.resourceConflict('This account is already linked to a person.', {
          personId: account.person_id,
        });
      }
      assertExpectedRevision(input.expectedRevision, account.revision);
      await this.recordAuthority.assertNoLegacyAuthority(organizationId, 'person', undefined, trx);
      await this.recordAuthority.assertNoLegacyAuthority(organizationId, 'account', undefined, trx);
      await trx
        .insertInto('persons')
        .values({
          id,
          organization_id: organizationId,
          kind: 'adult',
          given_name: input.givenName,
          family_name: input.familyName,
          date_of_birth: input.dateOfBirth,
          source: 'self_service',
          created_by: json(snapshotActor(principal)),
          created_by_person_id: null,
          merged_into_person_id: null,
        })
        .execute();
      for (const contact of contacts) {
        if (contact.verified) {
          // The database's unique index on verified primary contacts is the guarantee (a racing
          // request fails there); this read gives the person the way forward.
          const holder = await trx
            .selectFrom('contact_points')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('kind', '=', contact.kind)
            .where('value', '=', contact.value)
            .where('verified_at', 'is not', null)
            .where('is_primary', '=', true)
            .executeTakeFirst();
          if (holder) {
            throw errors.resourceConflict(
              `A record with this verified ${contact.kind === 'email' ? 'email address' : 'phone number'} already exists. Enter the claim code from the front desk to link your account to it.`,
              { kind: contact.kind, resolution: 'claim_existing_record' },
            );
          }
        }
        await this.insertContactPoint(trx, organizationId, id, contact);
      }
      const linked = await trx
        .updateTable('accounts')
        .set({ person_id: id, revision: account.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', account.id)
        .where('status', '=', 'active')
        .where('person_id', 'is', null)
        .where('revision', '=', account.revision)
        .executeTakeFirst();
      ensureUpdated(linked.numUpdatedRows, () =>
        errors.staleRevision(account.revision, account.revision + 1),
      );
      const reason = input.reason ?? null;
      const policyReferences = input.policyReferences ?? [];
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.createOwnPerson.id,
        targetType: 'person',
        targetId: id,
        afterRevision: 1,
        reason,
        correlationId,
        details: {
          kind: 'adult',
          source: 'self_service',
          accountId: account.id,
          contactKinds: contacts.map((c) => ({ kind: c.kind, verified: c.verified })),
          policyReferences,
        },
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.manageAccount.id,
        targetType: 'account',
        targetId: account.id,
        beforeRevision: account.revision,
        afterRevision: account.revision + 1,
        reason,
        correlationId,
        details: { operation: 'link', personId: id, via: 'self_registration', policyReferences },
      });
      await this.outbox.enqueue(trx, IdentityEvents.personCreated, {
        organizationId,
        aggregateType: 'person',
        aggregateId: id,
        payload: { personId: id, kind: 'adult', source: 'self_service' },
        correlationId,
      });
      await this.outbox.enqueue(trx, IdentityEvents.accountLinked, {
        organizationId,
        aggregateType: 'account',
        aggregateId: account.id,
        payload: { accountId: account.id, personId: id, via: 'self_registration' },
        correlationId,
      });
      await this.detectDuplicates(trx, principal, organizationId, id, correlationId);
      return this.detail(trx, organizationId, id);
    });
  }

  /**
   * SPK-IAM-002, §4.14: the email address and phone number the caller's own sign-in proved are
   * recorded on the person that login now represents. A desk-entered record holds what somebody
   * typed; an invitation, a claim or a staff role sent to an address needs it verified, and the
   * sign-in is that proof. Called inside the command that links the account or relies on the
   * address (claim, staff invitation), never on its own.
   *
   * Only a claim the provider marked verified counts (`email_verified === true`); an unverified one
   * is never copied. An address already verified on the person is left alone, so a second call
   * changes nothing. An address the person holds unverified becomes verified. A new one becomes
   * primary unless a verified primary of that kind is already there. When it is another person's
   * verified primary address nothing is written: one such address identifies one person
   * (SPK-IAM-007), and staff review the pair.
   */
  async adoptSignInContactsIn(
    trx: Trx,
    principal: Principal,
    identity: VerifiedIdentity | null,
    personId: string,
    correlationId: string | null,
  ): Promise<void> {
    const organizationId = principal.organizationId;
    if (!identity || !organizationId) return;
    const proven = verifiedContactClaims(identity).filter((c) => c.verified);
    if (proven.length === 0) return;
    const person = await trx
      .selectFrom('persons')
      .select(['id', 'status', 'revision'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', personId)
      .forUpdate()
      .executeTakeFirst();
    if (!person || person.status !== 'active') return;
    const written: Array<{ id: string; kind: 'email' | 'phone' }> = [];
    for (const contact of proven) {
      const own = await trx
        .selectFrom('contact_points')
        .select(['id', 'value', 'is_primary', 'verified_at'])
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', personId)
        .where('kind', '=', contact.kind)
        .execute();
      if (own.some((c) => c.value === contact.value && c.verified_at !== null)) continue;
      const holder = await trx
        .selectFrom('contact_points')
        .select('person_id')
        .where('organization_id', '=', organizationId)
        .where('kind', '=', contact.kind)
        .where('value', '=', contact.value)
        .where('verified_at', 'is not', null)
        .where('is_primary', '=', true)
        .executeTakeFirst();
      if (holder) {
        await this.flagCandidate(trx, principal, organizationId, personId, holder.person_id, {
          reasons: [`shared_verified_${contact.kind}`],
          score: DUPLICATE_SCORE_VERIFIED_CONTACT,
          correlationId,
        });
        continue;
      }
      const held = own.find((c) => c.value === contact.value);
      const becomesPrimary = !own.some((c) => c.is_primary && c.verified_at !== null);
      if (held) {
        if (becomesPrimary && !held.is_primary) {
          await trx
            .updateTable('contact_points')
            .set({ is_primary: false })
            .where('organization_id', '=', organizationId)
            .where('person_id', '=', personId)
            .where('kind', '=', contact.kind)
            .where('is_primary', '=', true)
            .execute();
        }
        await trx
          .updateTable('contact_points')
          .set({ verified_at: this.clock.now(), is_primary: held.is_primary || becomesPrimary })
          .where('organization_id', '=', organizationId)
          .where('id', '=', held.id)
          .execute();
        written.push({ id: held.id, kind: contact.kind });
      } else {
        written.push({
          id: await this.insertContactPoint(trx, organizationId, personId, {
            ...contact,
            isPrimary: becomesPrimary,
          }),
          kind: contact.kind,
        });
      }
    }
    if (written.length === 0) return;
    const revision = await this.bumpRevision(trx, organizationId, person);
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: IdentityActions.addContactPoint.id,
      targetType: 'person',
      targetId: personId,
      beforeRevision: person.revision,
      afterRevision: revision,
      correlationId,
      details: { operation: 'verified_by_sign_in', contactPoints: written },
    });
    await this.outbox.enqueue(trx, IdentityEvents.personUpdated, {
      organizationId,
      aggregateType: 'person',
      aggregateId: personId,
      payload: { personId, revision },
      correlationId,
    });
  }

  async getPerson(principal: Principal, id: string): Promise<PersonDetail> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    const row = await this.loadPerson(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('person');
    await this.authorization.require(principal, IdentityActions.readPerson, {
      type: 'person',
      id,
      organizationId,
      subjectPersonIds: [id],
      protected: true,
    });
    return this.detail(this.db, organizationId, id);
  }

  /**
   * PATCH /v1/people/{id} (SPK-IAM-001, SPK-IAM-003, §4.9). Self, holders of `register` and staff
   * may change a person (Proposed, pending DEC-094: `register` covers the registration data of a
   * child, its names, date of birth and contact points, like DEC-090 for availability). The answer
   * is the person only when the caller may also read it (identity.read_person); a `register`-only
   * holder gets the id and the new revision (R3-TRACE-A-05), so `register` never silently yields
   * `view`.
   *
   * Only a staff role that covers person updates changes `status`. When the person holds staff
   * memberships, a status change also needs the authority that manages them, over every facility
   * they cover (§2.1, §4.3, §4.14, SPK-AT-025). The principal resolver confers nothing on a person
   * who is not active, so the change ends or restores every staff role the person holds.
   */
  async updatePerson(
    principal: Principal,
    id: string,
    input: UpdatePersonInput,
    correlationId: string | null,
  ): Promise<UpdatePersonResponse> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      if (input.status !== undefined) {
        // §4.9: locked before the staff memberships are read. A membership being created
        // share-locks the person (lockPersonsForShare), so it either commits first and is counted
        // below, or waits and then finds the person inactive.
        await trx
          .selectFrom('persons')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('id', '=', id)
          .forNoKeyUpdate()
          .execute();
      }
      const current = await this.loadPerson(trx, organizationId, id);
      if (!current) throw errors.protectedNotFound('person');
      await this.authorization.require(principal, IdentityActions.updatePerson, {
        type: 'person',
        id,
        organizationId,
        subjectPersonIds: [id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, current.revision);
      if (current.status === 'merged') {
        throw errors.invalidTransition('Person', 'merged', 'update');
      }
      // §4.5 (R4-PRIVACY-02): kind is fixed when the record is made, and age moves with the clock,
      // so only a date of birth this command changes is checked against the kind. A child record
      // whose person has since reached ADULT_AGE_YEARS stays editable (names, status) and stays a
      // child record: what happens at majority is pending (DEC-004, README "Policy defaults").
      const dateOfBirthChanges =
        input.dateOfBirth !== undefined && input.dateOfBirth !== current.date_of_birth;
      const dateOfBirth = dateOfBirthChanges ? (input.dateOfBirth ?? null) : current.date_of_birth;
      if (dateOfBirthChanges) {
        assertKindMatchesDateOfBirth(current.kind, dateOfBirth, this.clock.now());
      }
      // A staff role that covers person updates, not staff kind alone (SPK-IAM-001).
      if (
        input.status !== undefined &&
        !(await staffAuthorityApplies(
          this.authorization,
          principal,
          IdentityActions.updatePerson,
          organizationId,
        ))
      ) {
        throw errors.accessDenied('Only staff may change a person status.');
      }
      if (input.status !== undefined && input.status !== current.status) {
        // §2.1, §4.3, §4.14, SPK-AT-025 (R3-SECURITY-01): deactivating or reactivating a person
        // with staff memberships ends or restores their staff authority. The same rule applies to
        // POST /staff-memberships/{id}/end and to taking over a staff login.
        await requireStaffLoginAuthority(this.authorization, trx, principal, organizationId, id);
      }
      // SPK-IAM-008 (proposed amendment PA-21): choosing, changing or clearing the colour is
      // refused while the organization has not turned person colours on; sending the stored
      // value back (a form that echoes the record) changes nothing and needs no switch.
      const colour = input.colour === undefined ? current.colour : input.colour;
      if (colour !== current.colour) {
        await this.capabilities.require(organizationId, 'person_colours', trx);
      }
      const result = await trx
        .updateTable('persons')
        .set({
          given_name: input.givenName ?? current.given_name,
          family_name: input.familyName ?? current.family_name,
          date_of_birth: dateOfBirth,
          status: input.status ?? current.status,
          colour,
          revision: current.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', current.revision)
        .executeTakeFirst();
      if (Number(result.numUpdatedRows) === 0) {
        throw errors.staleRevision(current.revision, current.revision + 1);
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.updatePerson.id,
        targetType: 'person',
        targetId: id,
        beforeRevision: current.revision,
        afterRevision: current.revision + 1,
        reason: input.reason ?? null,
        correlationId,
        details: { fields: Object.keys(input).filter((k) => k !== 'expectedRevision') },
      });
      await this.outbox.enqueue(trx, IdentityEvents.personUpdated, {
        organizationId,
        aggregateType: 'person',
        aggregateId: id,
        payload: { personId: id, revision: current.revision + 1 },
        correlationId,
      });
      if (!(await this.mayViewPerson(principal, organizationId, id))) {
        return { id, revision: current.revision + 1, detailWithheld: true as const };
      }
      return this.detail(trx, organizationId, id);
    });
  }

  /** The active adults who proved this address or number, for a message addressed to it. */
  async adultsWithVerifiedContact(
    db: Db | Trx,
    organizationId: string,
    contact: { kind: 'email' | 'phone'; value: string },
  ): Promise<string[]> {
    const rows = await db
      .selectFrom('contact_points')
      .innerJoin('persons', (join) =>
        join
          .onRef('persons.organization_id', '=', 'contact_points.organization_id')
          .onRef('persons.id', '=', 'contact_points.person_id'),
      )
      .select('persons.id')
      .distinct()
      .where('contact_points.organization_id', '=', organizationId)
      .where('contact_points.kind', '=', contact.kind)
      .where('contact_points.value', '=', normalizeContactValue(contact.kind, contact.value))
      .where('contact_points.verified_at', 'is not', null)
      .where('persons.status', '=', 'active')
      .where('persons.kind', '=', 'adult')
      .orderBy('persons.id')
      .execute();
    return rows.map((r) => r.id);
  }

  /**
   * Which of these people hold this email address, verified or not, compared without case (first-run
   * setup recognizes the administrator it created before). An in-process lookup for a caller that
   * authorized itself, not an authorization.
   */
  async peopleWithEmail(
    trx: Trx,
    organizationId: string,
    personIds: readonly string[],
    email: string,
  ): Promise<string[]> {
    if (personIds.length === 0) return [];
    const rows = await trx
      .selectFrom('contact_points')
      .select('person_id')
      .distinct()
      .where('organization_id', '=', organizationId)
      .where('person_id', 'in', [...new Set(personIds)])
      .where('kind', '=', 'email')
      .where(sql<boolean>`lower(value) = lower(${email})`)
      .execute();
    return rows.map((r) => r.person_id);
  }

  /**
   * POST /v1/people/{id}/contact-points (SPK-IAM-001). The answer echoes only the contact point the
   * caller sent (its own value, as normalized), so a `register`-only holder learns nothing it may
   * not read (SPK-IAM-003).
   *
   * An address the record already holds is not written a second time: the held contact point is
   * answered, and what was asked is applied to it (staff who confirmed it with the customer mark it
   * verified, `isPrimary` makes it the primary one). That holds for a caller who may read the
   * record; for anyone else it is written as sent, because the held one would tell them that the
   * address is there and verified.
   */
  async addContactPoint(
    principal: Principal,
    personId: string,
    input: AddContactPointInput,
    correlationId: string | null,
  ): Promise<ContactPoint> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      // §4.9: a merge or a deletion of this record that is running finishes first.
      await lockPersonsForShare(trx, organizationId, [personId]);
      const person = await this.loadPerson(trx, organizationId, personId);
      if (!person) throw errors.protectedNotFound('person');
      await this.authorization.require(principal, IdentityActions.addContactPoint, {
        type: 'person',
        id: personId,
        organizationId,
        subjectPersonIds: [personId],
        protected: true,
      });
      // Verified contacts address invitations and claims, so only a staff role that covers this
      // command may record one, never staff kind alone (SPK-IAM-001/002).
      if (
        input.verified &&
        !(await staffAuthorityApplies(
          this.authorization,
          principal,
          IdentityActions.addContactPoint,
          organizationId,
        ))
      ) {
        throw errors.accessDenied('Only staff may record a contact point as verified.');
      }
      const held = (await this.mayViewPerson(principal, organizationId, personId))
        ? await trx
            .selectFrom('contact_points')
            .select(['id', 'is_primary', 'verified_at'])
            .where('organization_id', '=', organizationId)
            .where('person_id', '=', personId)
            .where('kind', '=', input.kind)
            .where('value', '=', normalizeContactValue(input.kind, input.value))
            .orderBy('verified_at')
            .forUpdate()
            .executeTakeFirst()
        : undefined;
      const confirms = held !== undefined && input.verified && held.verified_at === null;
      const promotes = held !== undefined && input.isPrimary && !held.is_primary;
      const id = held
        ? await this.changeHeldContactPoint(trx, organizationId, personId, input.kind, held.id, {
            confirms,
            promotes,
          })
        : await this.insertContactPoint(trx, organizationId, personId, input);
      if (!held || confirms || promotes) {
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: IdentityActions.addContactPoint.id,
          targetType: 'person',
          targetId: personId,
          reason: input.reason ?? null,
          correlationId,
          details: {
            contactPointId: id,
            kind: input.kind,
            verified: input.verified,
            ...(held ? { operation: confirms ? 'confirmed_by_staff' : 'make_primary' } : {}),
          },
        });
      }
      const row = await trx
        .selectFrom('contact_points')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return toContactPoint(row);
    });
  }

  /**
   * POST /v1/people/{id}/contact-points/{contactPointId}/make-primary (ID-06, SPK-IAM-001, §4.9):
   * in one unit of work the person's other primary contact point of the same kind loses the flag
   * and this one gains it; `contact_points_primary_idx` stays the guarantee. Contact points are
   * part of PersonDetail, so the person's revision is the one `expectedRevision` names and the
   * command bumps it (identity.person_updated carries it).
   */
  async makePrimaryContactPoint(
    principal: Principal,
    personId: string,
    contactPointId: string,
    input: MakePrimaryContactPointInput,
    correlationId: string | null,
  ): Promise<MakePrimaryContactPointResponse> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      const { person, contact } = await this.lockContactPoint(
        trx,
        principal,
        organizationId,
        personId,
        contactPointId,
        input.expectedRevision,
      );
      // SPK-IAM-003 (R3-TRACE-A-05): the contact point itself only to a caller who may read the person.
      const readable = await this.mayViewPerson(principal, organizationId, personId);
      if (contact.is_primary) {
        return readable
          ? toContactPoint(contact)
          : {
              id: contactPointId,
              personId,
              kind: contact.kind,
              personRevision: person.revision,
              detailWithheld: true as const,
            };
      }
      await trx
        .updateTable('contact_points')
        .set({ is_primary: false })
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', personId)
        .where('kind', '=', contact.kind)
        .where('is_primary', '=', true)
        .execute();
      try {
        await trx
          .updateTable('contact_points')
          .set({ is_primary: true })
          .where('organization_id', '=', organizationId)
          .where('id', '=', contactPointId)
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.resourceConflict(
            'This verified contact point already identifies another person.',
            { kind: contact.kind },
          );
        }
        throw error;
      }
      const revision = await this.bumpRevision(trx, organizationId, person);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.makePrimaryContactPoint.id,
        targetType: 'person',
        targetId: personId,
        beforeRevision: person.revision,
        afterRevision: revision,
        reason: input.reason ?? null,
        correlationId,
        details: {
          operation: 'make_primary',
          contactPointId,
          kind: contact.kind,
          value: maskContactValue(contact.kind, contact.value),
        },
      });
      await this.outbox.enqueue(trx, IdentityEvents.personUpdated, {
        organizationId,
        aggregateType: 'person',
        aggregateId: personId,
        payload: { personId, revision },
        correlationId,
      });
      if (!readable) {
        return {
          id: contactPointId,
          personId,
          kind: contact.kind,
          personRevision: revision,
          detailWithheld: true as const,
        };
      }
      const row = await trx
        .selectFrom('contact_points')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', contactPointId)
        .executeTakeFirstOrThrow();
      return toContactPoint(row);
    });
  }

  /**
   * POST /v1/people/{id}/contact-points/{contactPointId}/remove (ID-06, SPK-IAM-001, §4.14): the
   * row is deleted; the audit record names its kind and a masked value only. Conservative rule
   * until verification and recovery are decided (DEC-018): the only verified contact point of a
   * person whose account is active is never removed (VALIDATION_FAILED `LAST_VERIFIED_CONTACT`),
   * so invitations, claims and recovery keep an address the person proved.
   */
  async removeContactPoint(
    principal: Principal,
    personId: string,
    contactPointId: string,
    input: RemoveContactPointInput,
    correlationId: string | null,
  ): Promise<ContactPointRemoved> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    return runInTransaction(this.uow, async ({ trx }) => {
      const { person, contact } = await this.lockContactPoint(
        trx,
        principal,
        organizationId,
        personId,
        contactPointId,
        input.expectedRevision,
      );
      if (contact.verified_at !== null) {
        const otherVerified = await trx
          .selectFrom('contact_points')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('person_id', '=', personId)
          .where('id', '<>', contactPointId)
          .where('verified_at', 'is not', null)
          .executeTakeFirst();
        const account = await trx
          .selectFrom('accounts')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('person_id', '=', personId)
          .where('status', '=', 'active')
          .executeTakeFirst();
        if (!otherVerified && account) {
          throw errors.validation(
            'The only verified contact point of a person with an account cannot be removed; verify another one first.',
            { code: 'LAST_VERIFIED_CONTACT', contactPointId },
          );
        }
      }
      await trx
        .deleteFrom('contact_points')
        .where('organization_id', '=', organizationId)
        .where('id', '=', contactPointId)
        .execute();
      const revision = await this.bumpRevision(trx, organizationId, person);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.removeContactPoint.id,
        targetType: 'person',
        targetId: personId,
        beforeRevision: person.revision,
        afterRevision: revision,
        reason: input.reason ?? null,
        correlationId,
        details: {
          operation: 'remove',
          contactPointId,
          kind: contact.kind,
          value: maskContactValue(contact.kind, contact.value),
          verified: contact.verified_at !== null,
          wasPrimary: contact.is_primary,
        },
      });
      await this.outbox.enqueue(trx, IdentityEvents.personUpdated, {
        organizationId,
        aggregateType: 'person',
        aggregateId: personId,
        payload: { personId, revision },
        correlationId,
      });
      return { removedContactPointId: contactPointId };
    });
  }

  /**
   * GET /v1/person-names (ID-02, SPK-IAM-002/003, §4.10, §4.14): names only, each person decided
   * with identity.read_person as a protected record. A person the caller may not view is left
   * out (never a 404 that would confirm the id). A merged person is shown when the caller may view
   * it or its surviving record, with `canonicalPersonId` naming the survivor. In process, an
   * empty list (or ids that are not record ids) answers an empty list, never a SQL error: the
   * HTTP query asks for 1 to 100 uuids, but callers in this process pass what they hold.
   */
  async personNames(principal: Principal, ids: readonly string[]): Promise<PersonName[]> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    const unique = [...new Set(ids)].filter(isUuid);
    if (unique.length === 0) return [];
    const rows = await this.db
      .selectFrom('persons')
      .select(['id', 'given_name', 'family_name', 'kind', 'merged_into_person_id', 'colour'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', unique)
      .execute();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const items: PersonName[] = [];
    for (const id of unique) {
      const row = byId.get(id);
      if (!row) continue;
      const canonical = row.merged_into_person_id
        ? await this.resolveCanonicalPersonId(organizationId, id)
        : id;
      const visible =
        (await this.mayViewPerson(principal, organizationId, id)) ||
        (canonical !== id && (await this.mayViewPerson(principal, organizationId, canonical)));
      if (!visible) continue;
      items.push({
        personId: row.id,
        canonicalPersonId: canonical,
        givenName: row.given_name,
        familyName: row.family_name,
        displayName: displayNameOf(row.given_name, row.family_name),
        kind: row.kind,
        colour: row.colour,
      });
    }
    return items;
  }

  /**
   * GET /v1/people (ID-02, SPK-IAM-002/003, §4.14, SCR-S-20): staff search by a name prefix of
   * the given or family name (or "given family" prefixes), or by an exact contact value (email
   * lower-cased, phone without separators). Merged persons only with `status=merged`. Keyset
   * order (lower(family_name), lower(given_name), id). Never dates of birth, contacts or
   * households. Coaches and officials do not hold identity.lookup_person: they see names only
   * through their assigned activities (entry and competition).
   */
  async searchPeople(
    principal: Principal,
    query: SearchPeopleQueryInput,
  ): Promise<Page<PersonSearchResult>> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    await this.authorization.require(principal, IdentityActions.lookupPerson, {
      type: 'person_directory',
      organizationId,
    });
    const term = query.query.trim();
    const lowered = term.toLowerCase();
    const contact = contactTerm(term);
    const contactMatches = new Set<string>();
    if (contact) {
      const rows = await this.db
        .selectFrom('contact_points')
        .select('person_id')
        .where('organization_id', '=', organizationId)
        .where('kind', '=', contact.kind)
        .where('value', 'in', contact.values)
        .execute();
      for (const row of rows) contactMatches.add(row.person_id);
    }
    const tokens = lowered.split(/\s+/).filter((t) => t.length > 0);
    const prefix = `${escapeLike(lowered)}%`;
    let rows = this.db
      .selectFrom('persons')
      .select(['id', 'given_name', 'family_name', 'kind', 'status'])
      // The keyset cursor is encoded from the database's own lowercasing, the same expressions the
      // order and the row comparison use, so a non-ASCII name never misplaces the page boundary.
      .select([
        sql<string>`lower(family_name)`.as('sort_family'),
        sql<string>`lower(given_name)`.as('sort_given'),
      ])
      .where('organization_id', '=', organizationId)
      // §4.14: a record whose data was deleted on request is nobody to look up any more.
      .where('erased_at', 'is', null)
      .where((eb) => {
        const given = eb.fn<string>('lower', ['given_name']);
        const family = eb.fn<string>('lower', ['family_name']);
        const matches = [eb(given, 'like', prefix), eb(family, 'like', prefix)];
        if (tokens.length >= 2) {
          matches.push(
            eb.and([
              eb(given, 'like', `${escapeLike(tokens[0] as string)}%`),
              eb(family, 'like', `${escapeLike(tokens.slice(1).join(' '))}%`),
            ]),
          );
        }
        if (contactMatches.size > 0) matches.push(eb('id', 'in', [...contactMatches]));
        return eb.or(matches);
      });
    rows = query.status
      ? rows.where('status', '=', query.status)
      : rows.where('status', '<>', 'merged');
    if (query.kind) rows = rows.where('kind', '=', query.kind);
    const cursor = decodeCursor(query.cursor, SearchCursor);
    if (cursor) {
      rows = rows.where(
        sql<SqlBool>`(lower(family_name), lower(given_name), id) > (${cursor.f}, ${cursor.g}, ${cursor.id}::uuid)`,
      );
    }
    const found = await rows
      .orderBy(sql`lower(family_name)`)
      .orderBy(sql`lower(given_name)`)
      .orderBy('id')
      .limit(query.limit + 1)
      .execute();
    const page = found.slice(0, query.limit);
    const last = page[page.length - 1];
    return {
      items: page.map((r) => ({
        id: r.id,
        givenName: r.given_name,
        familyName: r.family_name,
        kind: r.kind,
        status: r.status,
        matchedOn: contactMatches.has(r.id) ? 'contact' : 'name',
      })),
      nextCursor:
        found.length > query.limit && last
          ? encodeCursor({ f: last.sort_family, g: last.sort_given, id: last.id })
          : null,
    };
  }

  // -------------------------------------------------------------------------------------------
  // PersonDirectoryPort
  // -------------------------------------------------------------------------------------------
  /**
   * IF-09 (ID-01, §4.14): names only, keyed by person id; unknown, malformed and other-organization
   * ids are omitted. Reads through `trx ?? currentTransaction() ?? db`. Callers authorize their
   * context first (this is a lookup, not an authorization).
   */
  async displayNames(
    organizationId: string,
    personIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, PersonDisplayName>> {
    const ids = [...new Set(personIds)].filter(isUuid);
    const names = new Map<string, PersonDisplayName>();
    if (ids.length === 0) return names;
    const rows = await (trx ?? executorFor(this.db))
      .selectFrom('persons')
      .select(['id', 'given_name', 'family_name', 'kind', 'colour'])
      .where('organization_id', '=', organizationId)
      .where('id', 'in', ids)
      .execute();
    for (const row of rows) {
      names.set(row.id, {
        personId: row.id,
        givenName: row.given_name,
        familyName: row.family_name,
        displayName: displayNameOf(row.given_name, row.family_name),
        kind: row.kind,
        colour: row.colour,
      });
    }
    return names;
  }

  /**
   * IF-09 (ID-01, SPK-IAM-007 merge preserves history): `[canonical, ...every person merged into
   * it, transitively]`, nearest merges first. Modules holding immutable facts under an old id read
   * the survivor's history with it instead of rewriting rows. [] for an unknown, malformed or
   * other-organization id.
   */
  async personIdsResolvingTo(
    organizationId: string,
    personId: string,
    trx?: Trx,
  ): Promise<string[]> {
    if (!isUuid(personId)) return [];
    const db = trx ?? executorFor(this.db);
    const known = await db
      .selectFrom('persons')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', personId)
      .executeTakeFirst();
    if (!known) return [];
    const canonical = await this.resolveCanonicalPersonId(organizationId, personId, trx);
    const result = await sql<{ id: string; depth: number }>`
      with recursive chain (id, depth) as (
        select p.id, 0 from persons p
         where p.organization_id = ${organizationId} and p.id = ${canonical}::uuid
        union all
        select p.id, c.depth + 1 from persons p
          join chain c on p.merged_into_person_id = c.id
         where p.organization_id = ${organizationId} and c.depth < ${MAX_MERGE_DEPTH}
      )
      select id, min(depth) as depth from chain group by id order by min(depth), id
    `.execute(db);
    return result.rows.map((r) => r.id);
  }

  /**
   * R4-CARRY-01 (§4.12, SPK-IAM-007): `personIdsResolvingTo` for many people in one recursive
   * read. Each given id maps to exactly what `personIdsResolvingTo` answers for it: up the merge
   * chain to its canonical record (the same bounded walk as `canonicalPersonIdOf`), then every
   * person merged into that record, nearest first. [] for an unknown, malformed or
   * other-organization id.
   */
  async personIdsResolvingToMany(
    organizationId: string,
    personIds: readonly string[],
    trx?: Trx,
  ): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>(personIds.map((id) => [id, []]));
    const ids = [...new Set(personIds.filter(isUuid).map((id) => id.toLowerCase()))];
    if (ids.length === 0) return out;
    const db = trx ?? executorFor(this.db);
    const result = await sql<{ start_id: string; id: string }>`
      with recursive input (id) as (values ${sql.join(ids.map((id) => sql`(${id}::uuid)`))}),
      up (start_id, id, merged_into, hop) as (
        select p.id, p.id, p.merged_into_person_id, 0 from persons p
          join input i on i.id = p.id
         where p.organization_id = ${organizationId}
        union all
        select u.start_id, p.id, p.merged_into_person_id, u.hop + 1 from up u
          join persons p on p.id = u.merged_into
         where p.organization_id = ${organizationId} and u.hop < ${MAX_CANONICAL_HOPS}
      ),
      canon (start_id, canonical) as (
        select distinct on (start_id) start_id, id from up order by start_id, hop desc
      ),
      down (start_id, id, depth) as (
        select c.start_id, p.id, 0 from canon c
          join persons p on p.id = c.canonical
         where p.organization_id = ${organizationId}
        union all
        select d.start_id, p.id, d.depth + 1 from down d
          join persons p on p.merged_into_person_id = d.id
         where p.organization_id = ${organizationId} and d.depth < ${MAX_MERGE_DEPTH}
      )
      select start_id, id from down group by start_id, id order by start_id, min(depth), id
    `.execute(db);
    const byStart = new Map<string, string[]>();
    for (const row of result.rows) {
      const list = byStart.get(row.start_id) ?? [];
      list.push(row.id);
      byStart.set(row.start_id, list);
    }
    for (const id of out.keys()) {
      const resolved = isUuid(id) ? byStart.get(id.toLowerCase()) : undefined;
      if (resolved) out.set(id, [...resolved]);
    }
    return out;
  }

  /**
   * SPK-COMMS-004: which of these people can sign in, so that something shown only in the app can
   * reach them: an active account linked to the person, or to the record they were merged with
   * (SPK-IAM-007). Answers the given ids; it says nothing else about the account.
   */
  async personsWithActiveAccount(
    organizationId: string,
    personIds: readonly string[],
    trx?: Trx,
  ): Promise<Set<string>> {
    const resolving = await this.personIdsResolvingToMany(organizationId, personIds, trx);
    const all = [...new Set([...resolving.values()].flat())];
    if (all.length === 0) return new Set();
    const rows = await (trx ?? executorFor(this.db))
      .selectFrom('accounts')
      .select('person_id')
      .where('organization_id', '=', organizationId)
      .where('status', '=', 'active')
      .where('person_id', 'in', all)
      .execute();
    const withAccount = new Set(rows.map((r) => r.person_id));
    return new Set(
      [...resolving].filter(([, ids]) => ids.some((id) => withAccount.has(id))).map(([id]) => id),
    );
  }

  // -------------------------------------------------------------------------------------------
  async findPerson(
    organizationId: string,
    personId: string,
    trx?: Trx,
  ): Promise<PersonSummary | null> {
    // Called from other modules' commands and handlers: read through their transaction.
    const row = await this.loadPerson(trx ?? executorFor(this.db), organizationId, personId);
    if (!row) return null;
    return {
      id: row.id,
      organizationId: row.organization_id,
      kind: row.kind,
      status: row.status,
      dateOfBirth: row.date_of_birth,
      canonicalPersonId: await this.resolveCanonicalPersonId(organizationId, personId, trx),
    };
  }

  async resolveCanonicalPersonId(
    organizationId: string,
    personId: string,
    trx?: Trx,
  ): Promise<string> {
    // Merges form a chain (A→B, later B→C); follow it with a bounded walk.
    return canonicalPersonIdOf(trx ?? executorFor(this.db), organizationId, personId);
  }

  // -------------------------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------------------------
  /**
   * SPK-IAM-003, §4.10: whether the caller may read the person's record (identity.read_person,
   * `view`, as a protected record). The one rule for every place that decides it: the directory
   * reads, and the commands that answer with the record (R3-TRACE-A-05). Changing a person needs
   * identity.update_person (`register`), decided separately, so one permission never implies the
   * other.
   */
  private async mayViewPerson(
    principal: Principal,
    organizationId: string,
    personId: string,
  ): Promise<boolean> {
    const decision = await this.authorization.decide(principal, IdentityActions.readPerson, {
      type: 'person',
      id: personId,
      organizationId,
      subjectPersonIds: [personId],
      protected: true,
    });
    return decision.allowed;
  }

  /**
   * ID-06: locks the person (serializing contact point changes and person updates), authorizes
   * identity.add_contact_point on them as a protected record, checks the person's revision and
   * loads the contact point, which must be theirs (anything else reads as not found, §4.10).
   */
  private async lockContactPoint(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    personId: string,
    contactPointId: string,
    expectedRevision: number | undefined,
  ) {
    const person = await trx
      .selectFrom('persons')
      .select(['id', 'status', 'revision'])
      .where('organization_id', '=', organizationId)
      .where('id', '=', personId)
      .forUpdate()
      .executeTakeFirst();
    if (!person) throw errors.protectedNotFound('person');
    await this.authorization.require(principal, IdentityActions.addContactPoint, {
      type: 'person',
      id: personId,
      organizationId,
      subjectPersonIds: [personId],
      protected: true,
    });
    const contact = await trx
      .selectFrom('contact_points')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .where('id', '=', contactPointId)
      .executeTakeFirst();
    if (!contact) throw errors.protectedNotFound('contact_point');
    assertExpectedRevision(expectedRevision, person.revision);
    if (person.status === 'merged') {
      throw errors.invalidTransition('Person', 'merged', 'change_contact_point');
    }
    return { person, contact };
  }

  private async bumpRevision(
    trx: Trx,
    organizationId: string,
    person: { id: string; revision: number },
  ): Promise<number> {
    const updated = await trx
      .updateTable('persons')
      .set({ revision: person.revision + 1 })
      .where('organization_id', '=', organizationId)
      .where('id', '=', person.id)
      .where('revision', '=', person.revision)
      .executeTakeFirst();
    ensureUpdated(updated.numUpdatedRows, () =>
      errors.staleRevision(person.revision, person.revision + 1),
    );
    return person.revision + 1;
  }

  /** IF-40: the record already imported must carry the same content, else IMPORT_CONTENT_MISMATCH. */
  private async assertSameImport(
    trx: Trx,
    organizationId: string,
    existing: PersonRow,
    input: CreatePersonInput,
    provenance: ImportProvenance,
  ): Promise<void> {
    const mismatch = () =>
      importContentMismatch({ recordType: 'person', recordId: provenance.recordId });
    if (
      existing.organization_id !== organizationId ||
      existing.source !== 'import' ||
      existing.kind !== input.kind ||
      existing.given_name !== input.givenName ||
      existing.family_name !== input.familyName ||
      existing.date_of_birth !== (input.dateOfBirth ?? null)
    ) {
      throw mismatch();
    }
    const held = await trx
      .selectFrom('contact_points')
      .select(['kind', 'value'])
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', existing.id)
      .execute();
    const keys = new Set(held.map((c) => `${c.kind}:${c.value}`));
    for (const contact of input.contactPoints) {
      if (!keys.has(`${contact.kind}:${normalizeContactValue(contact.kind, contact.value)}`)) {
        throw mismatch();
      }
    }
  }

  /** `loadPerson` for many ids in one read (R4-CARRY-01); unknown and other-organization ids are omitted. */
  async loadPersons(
    db: Db | Trx,
    organizationId: string,
    ids: readonly string[],
  ): Promise<Map<string, PersonRow>> {
    const wanted = [...new Set(ids.filter(isUuid))];
    const out = new Map<string, PersonRow>();
    if (wanted.length === 0) return out;
    const rows = await db
      .selectFrom('persons')
      .select(personColumns)
      .where('persons.organization_id', '=', organizationId)
      .where('persons.id', 'in', wanted)
      .execute();
    const byId = new Map(rows.map((row) => [row.id, row as PersonRow]));
    for (const id of wanted) {
      const row = byId.get(id) ?? byId.get(id.toLowerCase());
      if (row) out.set(id, row);
    }
    return out;
  }

  /** A record deleted on request (§4.14) is not there any more: it can be neither read nor changed. */
  async loadPerson(db: Db | Trx, organizationId: string, id: string): Promise<PersonRow | null> {
    const row = await db
      .selectFrom('persons')
      .select(personColumns)
      .where('persons.organization_id', '=', organizationId)
      .where('persons.id', '=', id)
      .where('persons.erased_at', 'is', null)
      .executeTakeFirst();
    return (row as PersonRow | undefined) ?? null;
  }

  async detail(db: Db | Trx, organizationId: string, id: string): Promise<PersonDetail> {
    const row = await this.loadPerson(db, organizationId, id);
    if (!row) throw errors.protectedNotFound('person');
    const contacts = await db
      .selectFrom('contact_points')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', id)
      .orderBy('created_at')
      .execute();
    return { ...toPerson(row), contactPoints: contacts.map(toContactPoint) };
  }

  /** Confirms or promotes a contact point the person already holds; answers its id. */
  private async changeHeldContactPoint(
    trx: Trx,
    organizationId: string,
    personId: string,
    kind: 'email' | 'phone',
    id: string,
    change: { confirms: boolean; promotes: boolean },
  ): Promise<string> {
    if (!change.confirms && !change.promotes) return id;
    if (change.promotes) {
      await trx
        .updateTable('contact_points')
        .set({ is_primary: false })
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', personId)
        .where('kind', '=', kind)
        .where('is_primary', '=', true)
        .execute();
    }
    try {
      await trx
        .updateTable('contact_points')
        .set({
          ...(change.confirms ? { verified_at: this.clock.now() } : {}),
          ...(change.promotes ? { is_primary: true } : {}),
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .execute();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw errors.resourceConflict(
          'This verified contact point already identifies another person.',
          { kind },
        );
      }
      throw error;
    }
    return id;
  }

  private async insertContactPoint(
    trx: Trx,
    organizationId: string,
    personId: string,
    input: AddContactPointInput,
  ): Promise<string> {
    const id = newId();
    const value = normalizeContactValue(input.kind, input.value);
    if (input.isPrimary) {
      await trx
        .updateTable('contact_points')
        .set({ is_primary: false })
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', personId)
        .where('kind', '=', input.kind)
        .where('is_primary', '=', true)
        .execute();
    }
    try {
      await trx
        .insertInto('contact_points')
        .values({
          id,
          organization_id: organizationId,
          person_id: personId,
          kind: input.kind,
          value,
          is_primary: input.isPrimary,
          verified_at: input.verified ? this.clock.now() : null,
        })
        .execute();
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw errors.resourceConflict(
          'This verified contact point already identifies another person.',
          { kind: input.kind },
        );
      }
      throw error;
    }
    return id;
  }

  /**
   * SPK-IAM-007: detection only produces review candidates; nothing is merged automatically.
   * Signals: identical name + date of birth, or a verified primary contact value already held.
   */
  private async detectDuplicates(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    personId: string,
    correlationId: string | null,
  ): Promise<void> {
    const me = await this.loadPerson(trx, organizationId, personId);
    if (!me) return;
    const candidates = new Map<string, { reasons: string[]; score: number }>();
    if (me.date_of_birth) {
      const sameNameDob = await trx
        .selectFrom('persons')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('id', '<>', personId)
        .where('status', '=', 'active')
        .where('date_of_birth', '=', me.date_of_birth)
        .where((eb) =>
          eb.and([
            eb(eb.fn('lower', ['given_name']), '=', me.given_name.toLowerCase()),
            eb(eb.fn('lower', ['family_name']), '=', me.family_name.toLowerCase()),
          ]),
        )
        .execute();
      for (const row of sameNameDob) {
        candidates.set(row.id, {
          reasons: ['same_name_and_date_of_birth'],
          score: DUPLICATE_SCORE_NAME_DOB,
        });
      }
    }
    const myContacts = await trx
      .selectFrom('contact_points')
      .select(['kind', 'value'])
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', personId)
      .execute();
    for (const contact of myContacts) {
      const holders = await trx
        .selectFrom('contact_points')
        .select('person_id')
        .where('organization_id', '=', organizationId)
        .where('kind', '=', contact.kind)
        .where('value', '=', contact.value)
        .where('verified_at', 'is not', null)
        .where('person_id', '<>', personId)
        .execute();
      for (const holder of holders) {
        const existing = candidates.get(holder.person_id);
        const reason = `shared_verified_${contact.kind}`;
        if (existing) {
          existing.reasons.push(reason);
          existing.score = Math.min(100, existing.score + 10);
        } else {
          candidates.set(holder.person_id, {
            reasons: [reason],
            score: DUPLICATE_SCORE_VERIFIED_CONTACT,
          });
        }
      }
    }
    for (const [otherId, signal] of candidates) {
      await this.flagCandidate(trx, principal, organizationId, personId, otherId, {
        ...signal,
        correlationId,
      });
    }
  }

  /** One review candidate per pair; a pair already flagged or decided is left as it is. */
  private async flagCandidate(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    personId: string,
    otherId: string,
    signal: { reasons: string[]; score: number; correlationId: string | null },
  ): Promise<void> {
    const [a, b] = otherId < personId ? [otherId, personId] : [personId, otherId];
    const id = newId();
    const inserted = await trx
      .insertInto('duplicate_candidates')
      .values({
        id,
        organization_id: organizationId,
        person_a_id: a,
        person_b_id: b,
        reasons: signal.reasons,
        score: signal.score,
        flagged_by: json({ kind: 'system', actorLabel: 'identity.duplicate_detection' }),
        decision: null,
        decided_by: null,
        decided_at: null,
      })
      .onConflict((oc) => oc.columns(['organization_id', 'person_a_id', 'person_b_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!inserted) return;
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: IdentityActions.flagDuplicate.id,
      targetType: 'duplicate_candidate',
      targetId: id,
      correlationId: signal.correlationId,
      details: { personAId: a, personBId: b, reasons: signal.reasons, automatic: true },
    });
    await this.outbox.enqueue(trx, IdentityEvents.duplicateCandidateFlagged, {
      organizationId,
      aggregateType: 'duplicate_candidate',
      aggregateId: id,
      payload: { candidateId: id, personAId: a, personBId: b, score: signal.score },
      correlationId: signal.correlationId,
    });
  }
}
