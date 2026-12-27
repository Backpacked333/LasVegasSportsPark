import { createHash, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type Account,
  type CreateAccountInput,
  type Principal,
  type RegisterAccountInput,
  type RelinkAccountInput,
} from '@sportspark/contracts';
import { isUniqueViolation, pgConstraintName, type Db } from '@sportspark/db';
import {
  APP_CONFIG,
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  IDENTITY_PROVIDER,
  LocalJwtIdentityProvider,
  Outbox,
  RECORD_AUTHORITY_PORT,
  RateLimits,
  UnitOfWork,
  assertExpectedRevision,
  ensureUpdated,
  type AppConfig,
  type Clock,
  type IdentityProviderPort,
  type RecordAuthorityPort,
  type Trx,
  type VerifiedIdentity,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { runInTransaction } from '../identity.transaction-context';
import { IdentityEvents } from '../identity.events';
import { requireStaffLoginAuthority, toAccount } from '../identity.shared';
import { buildPrincipal } from './principal-resolver.service';

/**
 * Login accounts (SPK-IAM-002, SPK-AT-025). An account is the link between a provider identity
 * and at most one person. Recovery changes the provider identity only: it never creates, restores
 * or widens access grants, so a recovered account has exactly the verified access it had before.
 */
@Injectable()
export class AccountsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(IDENTITY_PROVIDER) private readonly identityProvider: IdentityProviderPort,
    @Inject(RECORD_AUTHORITY_PORT) private readonly recordAuthority: RecordAuthorityPort,
    private readonly rateLimits: RateLimits,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
  ) {}

  async createAccount(
    principal: Principal,
    input: CreateAccountInput,
    correlationId: string | null,
  ): Promise<Account> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    await this.authorization.require(principal, IdentityActions.manageAccount, {
      type: 'account',
      organizationId,
    });
    return runInTransaction(this.uow, async ({ trx }) => {
      if (input.personId) {
        // §4.9, SPK-IAM-007: share-locked before the status check, so a running merge (which holds
        // the person FOR UPDATE) finishes first and this check then sees 'merged' instead of the
        // account being linked behind the merge to a person whose accounts it has already moved.
        const person = await trx
          .selectFrom('persons')
          .select(['status'])
          .where('organization_id', '=', organizationId)
          .where('id', '=', input.personId)
          .forShare()
          .executeTakeFirst();
        if (!person) throw errors.notFound('person', input.personId);
        if (person.status !== 'active') {
          throw errors.invalidTransition('Person', person.status, 'link_account');
        }
        // §4.14, SPK-AT-025: provisioning the login of a staff person needs staff-role authority.
        await requireStaffLoginAuthority(
          this.authorization,
          trx,
          principal,
          organizationId,
          input.personId,
        );
      }
      const id = newId();
      try {
        await trx
          .insertInto('accounts')
          .values({
            id,
            organization_id: organizationId,
            issuer: input.issuer,
            subject: input.subject,
            person_id: input.personId ?? null,
            last_login_at: null,
            disabled_at: null,
            disabled_reason: null,
          })
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) throw this.conflict(error);
        throw error;
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.manageAccount.id,
        targetType: 'account',
        targetId: id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          operation: 'create',
          issuer: input.issuer,
          subject: input.subject,
          personId: input.personId ?? null,
        },
      });
      if (input.personId) {
        await this.outbox.enqueue(trx, IdentityEvents.accountLinked, {
          organizationId,
          aggregateType: 'account',
          aggregateId: id,
          payload: { accountId: id, personId: input.personId, via: 'staff' },
          correlationId,
        });
      }
      const row = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return toAccount(row);
    });
  }

  /**
   * POST /v1/accounts/register (SPK-IAM-001, SPK-IAM-002, SPK-UX-001 "Fresh installation"): the
   * verified identity of the bearer token gets a login account in the named organization. The
   * account is linked to no person and holds no grant, so it reads no private record: its holder
   * then claims the record staff created (`POST /claims/accept`) or creates their own adult record
   * (`POST /me/person`).
   *
   * The command is its own retry guard, since no principal exists to scope an idempotency key to:
   * `(issuer, subject)` is unique, and a repeat (or two requests racing) answers the same account.
   * An identity whose account is disabled, belongs to another organization, or represents a person
   * who is no longer active, is answered as the guard answers it: no active account matches. Who
   * may register is a guardian-verification policy (§6.6, DEC-004); the default is Proposed:
   * anyone the identity provider verified.
   *
   * Both apps send this at every sign-in, so only a request that would create an account counts
   * towards the `account_registration` limit of its address (§4.14): a returning person signs in
   * whatever others on the same network did.
   */
  async registerAccount(
    identity: VerifiedIdentity,
    input: RegisterAccountInput,
    correlationId: string | null,
    address: string,
  ): Promise<Account> {
    const organization = await this.db
      .selectFrom('organizations')
      .select(['id', 'status'])
      .where('slug', '=', input.organizationSlug)
      .executeTakeFirst();
    if (!organization || organization.status !== 'active') throw errors.notFound('organization');
    const organizationId = organization.id;
    const known = await this.db
      .selectFrom('accounts')
      .select('id')
      .where('issuer', '=', identity.issuer)
      .where('subject', '=', identity.subject)
      .executeTakeFirst();
    if (!known) await this.rateLimits.enforce('account_registration', address);
    return runInTransaction(this.uow, async ({ trx }) => {
      const id = newId();
      const inserted = await trx
        .insertInto('accounts')
        .values({
          id,
          organization_id: organizationId,
          issuer: identity.issuer,
          subject: identity.subject,
          person_id: null,
          last_login_at: null,
          disabled_at: null,
          disabled_reason: null,
        })
        .onConflict((oc) => oc.columns(['issuer', 'subject']).doNothing())
        .returning('id')
        .executeTakeFirst();
      const row = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('issuer', '=', identity.issuer)
        .where('subject', '=', identity.subject)
        .executeTakeFirstOrThrow();
      if (!inserted) {
        if (row.organization_id !== organizationId || row.status !== 'active') {
          throw errors.authenticationRequired('No active account matches this token.');
        }
        // The guard refuses an account whose person is inactive or merged: so does this answer,
        // rather than name an account the next request cannot use.
        if (row.person_id !== null) {
          const person = await trx
            .selectFrom('persons')
            .select('status')
            .where('organization_id', '=', organizationId)
            .where('id', '=', row.person_id)
            .executeTakeFirst();
          if (person?.status !== 'active') {
            throw errors.authenticationRequired('No active account matches this token.');
          }
        }
        return toAccount(row);
      }
      // §5.6, §4.7 invariant 11: while the legacy system is the writer of accounts, none is
      // created here (the refusal rolls the insert back). The route guard cannot do this for a
      // caller that has no principal yet, so the command asserts the port itself (K-11).
      await this.recordAuthority.assertNoLegacyAuthority(organizationId, 'account', undefined, trx);
      await this.audit.record(trx, {
        organizationId,
        actor: buildPrincipal({ id, organizationId, personId: null }, [], identity.sessionId),
        action: IdentityActions.registerAccount.id,
        targetType: 'account',
        targetId: id,
        afterRevision: 1,
        correlationId,
        details: { operation: 'register', issuer: identity.issuer, subject: identity.subject },
      });
      await this.outbox.enqueue(trx, IdentityEvents.accountRegistered, {
        organizationId,
        aggregateType: 'account',
        aggregateId: id,
        payload: { accountId: id },
        correlationId,
      });
      return toAccount(row);
    });
  }

  /**
   * The account a provider identity signs in to, in any organization and any status, or null
   * (SPK-IAM-002; first-run setup reads it before it links an administrator). An in-process
   * lookup for a caller that authorized itself, not an authorization.
   */
  async findByIdentity(
    trx: Trx,
    identity: { issuer: string; subject: string },
  ): Promise<(Account & { organizationId: string }) | null> {
    const row = await trx
      .selectFrom('accounts')
      .selectAll()
      .where('issuer', '=', identity.issuer)
      .where('subject', '=', identity.subject)
      .executeTakeFirst();
    return row ? { ...toAccount(row), organizationId: row.organization_id } : null;
  }

  /** The accounts linked to these people (same rules as `findByIdentity`), oldest first. */
  async listForPeople(
    trx: Trx,
    organizationId: string,
    personIds: readonly string[],
  ): Promise<Account[]> {
    if (personIds.length === 0) return [];
    const rows = await trx
      .selectFrom('accounts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('person_id', 'in', [...new Set(personIds)])
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    return rows.map(toAccount);
  }

  /**
   * SPK-AT-025: account recovery re-links the same account to a new provider identity. Grants,
   * relationships and staff memberships are untouched; only the verified prior access is restored.
   */
  async relinkAccount(
    principal: Principal,
    id: string,
    input: RelinkAccountInput,
    correlationId: string | null,
  ): Promise<Account> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    await this.authorization.require(principal, IdentityActions.manageAccount, {
      type: 'account',
      id,
      organizationId,
    });
    return runInTransaction(this.uow, async ({ trx }) => {
      // §4.9: locked before the authority, revision and status checks, so a concurrent recovery or
      // a person merge (which disables or moves the account) waits and then fails those checks
      // against the committed row instead of being overwritten or audited as if it had not run.
      const current = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw errors.notFound('account', id);
      // §4.14, SPK-AT-025: recovering the login of a person who holds a staff membership needs the
      // authority that assigns staff roles; support recovers customer accounts only. Verification
      // evidence, rate limits and a second approver remain pending (DEC-018, DEC-091).
      await requireStaffLoginAuthority(
        this.authorization,
        trx,
        principal,
        organizationId,
        current.person_id,
      );
      assertExpectedRevision(input.expectedRevision, current.revision);
      // Recovery restores only the prior access: a disabled account (disabled by a merge, or by
      // staff) is not re-activated by pointing it at another provider identity.
      if (current.status !== 'active') {
        throw errors.invalidTransition('Account', current.status, 'relink');
      }
      let relinked: { numUpdatedRows: bigint };
      try {
        relinked = await trx
          .updateTable('accounts')
          .set({
            issuer: input.issuer,
            subject: input.subject,
            revision: current.revision + 1,
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', id)
          .where('revision', '=', current.revision)
          .executeTakeFirst();
      } catch (error) {
        if (isUniqueViolation(error)) throw this.conflict(error);
        throw error;
      }
      // Never audit or announce a relink that did not happen (§4.9, §4.14).
      ensureUpdated(relinked.numUpdatedRows, () =>
        errors.staleRevision(current.revision, current.revision + 1),
      );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.manageAccount.id,
        targetType: 'account',
        targetId: id,
        beforeRevision: current.revision,
        afterRevision: current.revision + 1,
        reason: input.reason,
        correlationId,
        // The trail names which provider identity received the account (§4.14 audited actions).
        details: {
          operation: 'relink',
          previousIssuer: current.issuer,
          previousSubject: current.subject,
          issuer: input.issuer,
          subject: input.subject,
        },
      });
      await this.outbox.enqueue(trx, IdentityEvents.accountRelinked, {
        organizationId,
        aggregateType: 'account',
        aggregateId: id,
        payload: { accountId: id, personId: current.person_id },
        correlationId,
      });
      const row = await trx
        .selectFrom('accounts')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      return toAccount(row);
    });
  }

  /**
   * Development-only token minting for manual testing. Exists only when the local identity
   * provider is configured outside production; otherwise the route reports NOT_FOUND so the
   * endpoint is indistinguishable from absent (§5.2 security boundary).
   */
  async mintDevToken(
    input: {
      accountId: string;
      sessionId?: string;
      ttlSeconds?: number;
      passcode?: string;
    },
    origin: { host?: string | null; remoteAddress?: string | null; forwarded?: boolean } = {},
  ): Promise<{ token: string; accountId: string; expiresAt: string }> {
    if (
      this.config.AUTH_MODE !== 'local' ||
      this.config.NODE_ENV === 'production' ||
      !(this.identityProvider instanceof LocalJwtIdentityProvider)
    ) {
      throw errors.notFound('route');
    }
    // A protected staging host: the passcode is required and compared in constant time.
    const required = this.config.DEV_TOKENS_PASSCODE;
    if (required !== undefined) {
      if (!passcodeMatches(required, input.passcode)) {
        throw errors.authenticationRequired('The staging passcode is missing or wrong.');
      }
    } else if (!isDeveloperNetworkRequest(origin)) {
      // §4.14: without a passcode the route exists only on a developer's own machine or local
      // network: a request over loopback addressed to localhost or an emulator's alias for it,
      // or one from a private address to the machine's private IP (a phone on the same Wi-Fi).
      // A host reached by a domain name (a staging or cloud host) needs DEV_TOKENS_PASSCODE, and
      // so does any request a proxy forwarded (a private-address proxy in front of a deployment
      // would otherwise pass a caller-supplied private Host).
      throw errors.notFound('route');
    }
    const account = await this.db
      .selectFrom('accounts')
      .select(['id', 'issuer', 'subject', 'status'])
      .where('id', '=', input.accountId)
      .executeTakeFirst();
    if (!account || account.status !== 'active') throw errors.notFound('account', input.accountId);
    if (account.issuer !== this.config.AUTH_ISSUER) {
      throw errors.validation('The account belongs to another identity provider.');
    }
    const ttl = input.ttlSeconds ?? this.config.AUTH_TOKEN_TTL_SECONDS;
    const token = await this.identityProvider.mint({
      subject: account.subject,
      sessionId: input.sessionId ?? newId(),
      ttlSeconds: ttl,
    });
    return {
      token,
      accountId: account.id,
      expiresAt: new Date(this.clock.now().getTime() + ttl * 1000).toISOString(),
    };
  }

  private conflict(error: unknown) {
    const constraint = pgConstraintName(error) ?? '';
    if (constraint.includes('one_active_per_person')) {
      return errors.resourceConflict('This person already has an active account.');
    }
    return errors.resourceConflict('An account already exists for this provider identity.');
  }
}

/** Constant-time comparison of a staging passcode (no early exit on the first differing byte). */
function passcodeMatches(required: string, given: string | undefined): boolean {
  if (given === undefined) return false;
  const a = createHash('sha256').update(required).digest();
  const b = createHash('sha256').update(given).digest();
  return timingSafeEqual(a, b);
}

/** Emulator aliases for the developer's machine (Android emulator, Genymotion). */
const EMULATOR_HOST_ALIASES = new Set(['10.0.2.2', '10.0.3.2']);

/** See `mintDevToken`: the developer's machine or a device on the same private network. */
function isDeveloperNetworkRequest(origin: {
  host?: string | null;
  remoteAddress?: string | null;
  forwarded?: boolean;
}): boolean {
  if (origin.forwarded) return false;
  const host = origin.host ?? null;
  if (isLoopback(origin.remoteAddress)) {
    return isLoopback(host) || (!!host && EMULATOR_HOST_ALIASES.has(host));
  }
  return isPrivateIPv4(host) && isPrivateIPv4(origin.remoteAddress);
}

/** An RFC 1918 IPv4 literal (also IPv4-mapped), never a host name. */
function isPrivateIPv4(value: string | null | undefined): boolean {
  const match = /^(?:::ffff:)?(\d+)\.(\d+)\.\d+\.\d+$/i.exec(value ?? '');
  if (!match) return false;
  const [a, b] = [Number(match[1]), Number(match[2])];
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** A loopback host name or address (`localhost`, 127.0.0.0/8, ::1, IPv4-mapped loopback). */
function isLoopback(value: string | null | undefined): boolean {
  if (!value) return false;
  const host = value.replace(/^\[|\]$/g, '').toLowerCase();
  return (
    host === 'localhost' ||
    host === '::1' ||
    /^127\.\d+\.\d+\.\d+$/.test(host) ||
    /^::ffff:127\.\d+\.\d+\.\d+$/.test(host)
  );
}
