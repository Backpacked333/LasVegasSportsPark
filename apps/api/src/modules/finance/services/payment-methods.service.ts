import { Inject, Injectable, Logger } from '@nestjs/common';
import {
  errors,
  newId,
  type AddPaymentMethodInput,
  type DomainError,
  type ListMyPaymentMethodsQuery,
  type MakeDefaultPaymentMethodInput,
  type Principal,
  type RemovePaymentMethodInput,
  type SavedPaymentMethod,
  type SavedPaymentMethodList,
} from '@sportspark/contracts';
import { json, type Db, type PaymentMethodsTable, type PaymentStartedFrom } from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import {
  APP_CONFIG,
  AuditWriter,
  AuthorizationService,
  CLOCK,
  CapabilityService,
  DATABASE,
  Outbox,
  RecoveryMode,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  type AppConfig,
  type Clock,
  type Trx,
} from '../../../kernel';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import { FINANCE_POLICY_CONFIG, type FinancePolicyConfig } from '../finance.policy';
import {
  HOSTED_PAGE_METHOD_REF,
  PAYMENT_PROVIDER_PORT,
  type PaymentProviderPort,
  type ProviderActionPayload,
  type ProviderSaveMethodResult,
} from '../finance.ports';
import {
  paymentReturnUrl,
  LIVE_ATTEMPT_STATES,
  financeSystem,
  iso,
  isoOrNull,
  minutesFrom,
  organizationOf,
  refuseDuringRecovery,
  type Reader,
} from '../finance.shared';
import { SavedPaymentMethodMachine } from '../finance.state-machines';
import { ProviderCustomersService } from './provider-customers.service';

export type PaymentMethodRow = Selectable<PaymentMethodsTable>;

const CAPABILITY = 'saved_payment_methods' as const;
/** Statuses a person's list shows by default: usable, or a set-up still being confirmed. */
const USABLE = ['active', 'pending', 'unknown'] as const;

/**
 * Saved payment methods (SPK-PAY-017, proposed amendment PA-16; capability
 * `saved_payment_methods`, DEC-116 pending; handoff M 2b and M 3b).
 *
 * - **What is kept**: the provider's reference of the vaulted method and its display facts
 *   (brand, last four digits, expiry). The set-up token is passed to the provider and never
 *   stored; a card number never arrives (§4.14; the contract and the database refuse one).
 * - **Whose**: every command and read is the signed-in adult's own. Another person's method id
 *   answers NOT_FOUND (§4.10); the database ties every charge and plan to a method of its own
 *   payer (migration 0698).
 * - **Provider calls** happen outside any transaction (§4.11): the row is created `pending`, the
 *   provider is asked with the row id as idempotency key, and the answer is recorded as a fact.
 *   No answer is `unknown`, never `failed`: the sweep asks the provider again by the same key.
 * - Saving a method needs the capability; listing, removing and choosing the default never do.
 */
@Injectable()
export class PaymentMethodsService {
  private readonly logger = new Logger(PaymentMethodsService.name);
  /** When a set-up whose page is still open was last asked about (`sweep`). */
  private readonly askedAt = new Map<string, number>();

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PAYMENT_PROVIDER_PORT) private readonly provider: PaymentProviderPort,
    @Inject(FINANCE_POLICY_CONFIG) private readonly config: FinancePolicyConfig,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly recovery: RecoveryMode,
    private readonly customers: ProviderCustomersService,
    @Inject(APP_CONFIG) private readonly appConfig: AppConfig,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  /** The adult a method route acts for: the signed-in person, with `pay` over themselves. */
  private async requireSelf(
    principal: Principal,
    action: (typeof FinanceActions)[keyof typeof FinanceActions],
    id: string | null,
  ): Promise<{ organizationId: string; personId: string }> {
    const organizationId = organizationOf(principal);
    if (!principal.personId) throw errors.accessDenied();
    await this.authorization.require(principal, action, {
      type: 'payment_method',
      id: id ?? undefined,
      organizationId,
      subjectPersonIds: [principal.personId],
      // A method id is never confirmed to anyone but its owner (§4.10); the list hides nothing.
      protected: id !== null,
    });
    return { organizationId, personId: principal.personId };
  }

  private async load(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<PaymentMethodRow | undefined> {
    let q = db
      .selectFrom('payment_methods')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /** The caller's own method, locked; anyone else's (or none) is NOT_FOUND (§4.10). */
  private async loadOwn(
    trx: Trx,
    organizationId: string,
    personId: string,
    id: string,
  ): Promise<PaymentMethodRow> {
    const row = await this.load(trx, organizationId, id, true);
    if (!row || row.owner_person_id !== personId) throw errors.protectedNotFound('payment method');
    return row;
  }

  private async plansCharging(
    db: Reader,
    organizationId: string,
    methodIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const byMethod = new Map<string, string[]>();
    if (methodIds.length === 0) return byMethod;
    const plans = await db
      .selectFrom('installment_plans')
      .select(['id', 'payment_method_id'])
      .where('organization_id', '=', organizationId)
      .where('payment_method_id', 'in', [...methodIds])
      .where('status', '=', 'active')
      .execute();
    for (const plan of plans) {
      const list = byMethod.get(plan.payment_method_id as string) ?? [];
      list.push(plan.id);
      byMethod.set(plan.payment_method_id as string, list);
    }
    return byMethod;
  }

  private view(
    row: PaymentMethodRow,
    inUseByPlan: boolean,
    actionRequired: ProviderActionPayload | null = null,
  ): SavedPaymentMethod {
    return {
      id: row.id,
      status: row.status,
      brand: row.brand,
      last4: row.last4,
      expMonth: row.exp_month,
      expYear: row.exp_year,
      isDefault: row.is_default,
      inUseByPlan,
      failureReason: row.failure_reason,
      actionRequired,
      revision: row.revision,
      createdAt: iso(row.created_at),
      removedAt: isoOrNull(row.removed_at),
    };
  }

  private async viewOne(
    db: Reader,
    row: PaymentMethodRow,
    actionRequired: ProviderActionPayload | null = null,
  ): Promise<SavedPaymentMethod> {
    const plans = await this.plansCharging(db, row.organization_id, [row.id]);
    return this.view(row, plans.has(row.id), actionRequired);
  }

  /** GET /me/payment-methods: the caller's own methods, the default first. */
  async list(
    principal: Principal,
    query: ListMyPaymentMethodsQuery,
  ): Promise<SavedPaymentMethodList> {
    const { organizationId, personId } = await this.requireSelf(
      principal,
      FinanceActions.manageOwnPaymentMethods,
      null,
    );
    let q = this.db
      .selectFrom('payment_methods')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('owner_person_id', '=', personId);
    if (query.include === 'usable') {
      q = q.where('status', 'in', [...USABLE]);
      // A card another provider keeps cannot be charged through this one, so it is not offered.
      if (this.provider.clientConfiguration.cardEntry !== 'none') {
        q = q.where('provider', '=', this.provider.name);
      }
    }
    const rows = await q
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'desc')
      .orderBy('id')
      .limit(100)
      .execute();
    const plans = await this.plansCharging(
      this.db,
      organizationId,
      rows.map((r) => r.id),
    );
    return { items: rows.map((r) => this.view(r, plans.has(r.id))) };
  }

  // -------------------------------------------------------------------------------------------
  // POST /me/payment-methods
  // -------------------------------------------------------------------------------------------

  async add(
    principal: Principal,
    input: AddPaymentMethodInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom = 'app',
  ): Promise<SavedPaymentMethod> {
    const { organizationId, personId } = await this.requireSelf(
      principal,
      FinanceActions.savePaymentMethod,
      null,
    );
    if (input.cardPage && !this.provider.hostsCardEntry) {
      throw errors.resourceConflict('Cards cannot be used here at the moment.', {
        code: 'CARDS_NOT_ACCEPTED',
      });
    }
    const id = newId();
    await this.uow.run(async ({ trx }) => {
      await this.capabilities.require(organizationId, CAPABILITY, trx);
      await this.authorization.require(principal, FinanceActions.savePaymentMethod, {
        type: 'payment_method',
        id,
        organizationId,
        subjectPersonIds: [personId],
      });
      // §5.8 / SPK-AT-028: no provider call while the organization recovers from a restore.
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      // One set-up at a time per person, so the limits below count what was committed.
      await this.lockPerson(trx, organizationId, personId);
      await this.assertWithinLimits(trx, organizationId, personId);
      await trx
        .insertInto('payment_methods')
        .values({
          id,
          organization_id: organizationId,
          owner_person_id: personId,
          provider: this.provider.name,
          provider_method_ref: null,
          brand: null,
          last4: null,
          exp_month: null,
          exp_year: null,
          status: 'pending',
          is_default: false,
          failure_reason: null,
          unknown_since: null,
          activated_at: null,
          removed_at: null,
          provider_removed_at: null,
          created_by: json(snapshotActor(principal)),
          // The injected clock, so the set-up window and the sweep count the same time.
          created_at: this.clock.now(),
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'finance.save_payment_method',
        targetType: 'payment_method',
        targetId: id,
        afterRevision: 1,
        correlationId,
        details: { provider: this.provider.name, makeDefault: input.makeDefault },
      });
    });
    // §4.11: the provider is called outside any transaction, with the row id as idempotency key.
    let result: ProviderSaveMethodResult | null = null;
    let asked = false;
    try {
      const customer = await this.customers.ensure(organizationId, personId);
      asked = true;
      result = await this.provider.saveMethod({
        ...customer,
        idempotencyKey: id,
        // Null: the card is entered on the provider's own page.
        setupToken: input.setupToken ?? null,
        returnUrl: paymentReturnUrl(this.appConfig, startedFrom, { card: id }),
        submittedAt: this.clock.now(),
        metadata: { organizationId, paymentMethodId: id },
      });
    } catch (error) {
      this.logger.warn(`payment method ${id}: set-up outcome unknown (${String(error)})`);
      // Without the customer no set-up was started, so there is nothing to find out later.
      if (!asked) result = { status: 'failed', failureReason: 'provider_unreachable' };
    }
    return this.recordAndView(organizationId, id, result, {
      makeDefault: input.makeDefault,
      actor: principal,
      correlationId,
    });
  }

  /**
   * POST /me/payment-methods/{id}/check: the person came back from the provider's page, or wants to
   * go on with one still open. The provider says what became of it; the way back proves nothing.
   */
  async check(
    principal: Principal,
    id: string,
    correlationId: string | null,
  ): Promise<SavedPaymentMethod> {
    const { organizationId, personId } = await this.requireSelf(
      principal,
      FinanceActions.manageOwnPaymentMethods,
      id,
    );
    const row = await this.load(this.db, organizationId, id);
    if (!row || row.owner_person_id !== personId) throw errors.protectedNotFound('payment method');
    if (row.status !== 'pending' && row.status !== 'unknown') return this.viewOne(this.db, row);
    let found: Awaited<ReturnType<PaymentMethodsService['lookUp']>>;
    try {
      found = await this.lookUp(row);
    } catch (error) {
      this.logger.warn(`payment method ${id}: check unanswered (${String(error)})`);
      return this.viewOne(this.db, row);
    }
    // "No record" soon after the set-up began proves nothing yet; the sweep decides it later.
    if (!found.result) return this.viewOne(this.db, row);
    return this.recordAndView(organizationId, id, found.result, {
      makeDefault: found.makeDefault,
      actor: principal,
      correlationId,
    });
  }

  /** What the provider knows of a set-up, asked outside any transaction. */
  private async lookUp(
    row: PaymentMethodRow,
  ): Promise<{ result: ProviderSaveMethodResult | null; makeDefault: boolean }> {
    if (row.provider !== this.provider.name) {
      throw new Error(`it was started with ${row.provider}, which is not selected now`);
    }
    const page = await this.db
      .selectFrom('payment_method_setup_pages')
      .select(['provider_reference', 'make_default'])
      .where('organization_id', '=', row.organization_id)
      .where('payment_method_id', '=', row.id)
      .executeTakeFirst();
    const result = await this.provider.retrieveSavedMethod({
      ...(await this.customers.known(row.organization_id, row.owner_person_id)),
      idempotencyKey: row.id,
      setupReference: page?.provider_reference ?? null,
      submittedAt: new Date(row.created_at),
    });
    return { result, makeDefault: page?.make_default ?? false };
  }

  private async recordAndView(
    organizationId: string,
    id: string,
    result: ProviderSaveMethodResult | null,
    context: { makeDefault: boolean; actor: Principal; correlationId: string | null },
  ): Promise<SavedPaymentMethod> {
    const row = await this.uow.run(({ trx }) =>
      this.recordSetupOutcome(trx, organizationId, id, result, context),
    );
    const waits = row.status === 'pending' || row.status === 'unknown';
    // The page's address is for the person who asked, now: it is neither stored nor listed.
    const action = result?.status === 'requires_action' && waits ? result.actionPayload : null;
    return this.viewOne(this.db, row, action);
  }

  /**
   * Card testing and list size (§4.14, DEC-116 pending): a person holds at most
   * `maxPerPerson` methods that are active or being confirmed, and starts at most
   * `setupsPerWindow` set-ups per window whatever their outcome.
   */
  private async assertWithinLimits(
    trx: Trx,
    organizationId: string,
    personId: string,
  ): Promise<void> {
    const rule = this.config.savedMethods;
    const now = this.clock.now();
    const since = minutesFrom(now, -rule.setupWindowMinutes);
    const recent = await trx
      .selectFrom('payment_methods')
      .select('created_at')
      .where('organization_id', '=', organizationId)
      .where('owner_person_id', '=', personId)
      .where('created_at', '>', since)
      .orderBy('created_at')
      .limit(rule.setupsPerWindow + 1)
      .execute();
    if (recent.length >= rule.setupsPerWindow) {
      const oldest = new Date((recent[0] as { created_at: Date }).created_at);
      const wait = Math.ceil(
        (oldest.getTime() + rule.setupWindowMinutes * 60_000 - now.getTime()) / 1000,
      );
      throw errors.rateLimited(Math.max(1, wait));
    }
    const held = await trx
      .selectFrom('payment_methods')
      .select((eb) => eb.fn.countAll<number>().as('n'))
      .where('organization_id', '=', organizationId)
      .where('owner_person_id', '=', personId)
      .where('status', 'in', [...USABLE])
      .executeTakeFirstOrThrow();
    if (Number(held.n) >= rule.maxPerPerson) {
      throw errors.resourceConflict(
        'You already have the most saved payment methods allowed. Remove one first.',
        { code: 'PAYMENT_METHOD_LIMIT', maxPerPerson: rule.maxPerPerson },
      );
    }
  }

  /**
   * One person's set-ups, set-up outcomes, removals and choice of default, one at a time
   * (transaction-scoped advisory lock). Always taken before any `payment_methods` row lock.
   */
  private async lockPerson(trx: Trx, organizationId: string, personId: string): Promise<void> {
    await sql`select pg_advisory_xact_lock(hashtextextended(${`payment-methods:${organizationId}:${personId}`}, 0))`.execute(
      trx,
    );
  }

  /**
   * Records what the provider answered for a set-up (`null`: no answer). Evidence that arrives for
   * a row already settled changes nothing (a webhook-free provider answer is applied once).
   */
  private async recordSetupOutcome(
    trx: Trx,
    organizationId: string,
    id: string,
    result: ProviderSaveMethodResult | null,
    context: { makeDefault: boolean; actor: Principal; correlationId: string | null },
  ): Promise<PaymentMethodRow> {
    // The person lock first, then the row (the order of remove and make-default too): outcomes of
    // one person's set-ups are recorded one at a time, so the default chosen below reads what the
    // others committed.
    const owner = await this.load(trx, organizationId, id);
    if (!owner) throw errors.internal('payment method vanished');
    await this.lockPerson(trx, organizationId, owner.owner_person_id);
    const row = await this.load(trx, organizationId, id, true);
    if (!row) throw errors.internal('payment method vanished');
    const now = this.clock.now();
    if (result?.status === 'requires_action') {
      // The card is still to be entered: only which page belongs to this set-up is kept.
      await trx
        .insertInto('payment_method_setup_pages')
        .values({
          payment_method_id: id,
          organization_id: organizationId,
          person_id: row.owner_person_id,
          provider: this.provider.name,
          provider_reference: result.setupReference,
          opened_at: now,
          make_default: context.makeDefault,
        })
        .onConflict((oc) => oc.column('payment_method_id').doNothing())
        .execute();
      return row;
    }
    if (result === null) {
      if (!SavedPaymentMethodMachine.can(row.status, 'lose_track')) return row;
      await trx
        .updateTable('payment_methods')
        .set({
          status: SavedPaymentMethodMachine.next(row.status, 'lose_track'),
          unknown_since: now,
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: financeSystem(organizationId, 'finance.payment_methods'),
        action: 'finance.payment_method_outcome_unknown',
        targetType: 'payment_method',
        targetId: id,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        correlationId: context.correlationId,
      });
      return (await this.load(trx, organizationId, id)) as PaymentMethodRow;
    }
    if (result.status === 'failed') {
      if (!SavedPaymentMethodMachine.can(row.status, 'fail')) return row;
      await trx
        .updateTable('payment_methods')
        .set({
          status: SavedPaymentMethodMachine.next(row.status, 'fail'),
          failure_reason: result.failureReason.slice(0, 200),
          revision: row.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: financeSystem(organizationId, 'finance.payment_methods'),
        action: 'finance.payment_method_setup_failed',
        targetType: 'payment_method',
        targetId: id,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        correlationId: context.correlationId,
        details: { failureReason: result.failureReason.slice(0, 200) },
      });
      return (await this.load(trx, organizationId, id)) as PaymentMethodRow;
    }
    if (!SavedPaymentMethodMachine.can(row.status, 'activate')) return row;
    // The first usable method is the default; a later one only when asked. Without the person
    // lock taken above, two set-ups of one person answered at once would both find no default
    // (the row lock below locks nothing when there is none) and the second would break the
    // one-default index with an internal error; with it, the second reads the first's default
    // and is saved as not the default.
    const currentDefault = await trx
      .selectFrom('payment_methods')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('owner_person_id', '=', row.owner_person_id)
      .where('is_default', '=', true)
      .forUpdate()
      .executeTakeFirst();
    const becomesDefault = context.makeDefault || !currentDefault;
    if (becomesDefault && currentDefault) {
      await trx
        .updateTable('payment_methods')
        .set((eb) => ({ is_default: false, revision: eb('revision', '+', 1) }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', currentDefault.id)
        .execute();
    }
    await trx
      .updateTable('payment_methods')
      .set({
        status: SavedPaymentMethodMachine.next(row.status, 'activate'),
        provider_method_ref: result.methodReference,
        brand: normalizeBrand(result.display.brand),
        last4: result.display.last4,
        exp_month: result.display.expMonth,
        exp_year: result.display.expYear,
        activated_at: now,
        is_default: becomesDefault,
        revision: row.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .where('revision', '=', row.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor: financeSystem(organizationId, 'finance.payment_methods'),
      action: 'finance.payment_method_saved',
      targetType: 'payment_method',
      targetId: id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      correlationId: context.correlationId,
      // Display facts are not secrets, but the audit trail needs none of them.
      details: { isDefault: becomesDefault },
    });
    await this.outbox.enqueue(trx, FinanceEvents.paymentMethodSaved, {
      organizationId,
      aggregateType: 'payment_method',
      aggregateId: id,
      correlationId: context.correlationId,
      payload: { organizationId, paymentMethodId: id, ownerPersonId: row.owner_person_id },
    });
    return (await this.load(trx, organizationId, id)) as PaymentMethodRow;
  }

  // -------------------------------------------------------------------------------------------
  // POST /me/payment-methods/{id}/remove and /make-default
  // -------------------------------------------------------------------------------------------

  async remove(
    principal: Principal,
    id: string,
    input: RemovePaymentMethodInput,
    correlationId: string | null,
  ): Promise<SavedPaymentMethod> {
    const { organizationId, personId } = await this.requireSelf(
      principal,
      FinanceActions.manageOwnPaymentMethods,
      id,
    );
    const removed = await this.uow.run(async ({ trx }) => {
      // Hands the default on: ordered with set-up outcomes and make-default (person lock first).
      await this.lockPerson(trx, organizationId, personId);
      const row = await this.loadOwn(trx, organizationId, personId, id);
      await this.authorization.require(principal, FinanceActions.manageOwnPaymentMethods, {
        type: 'payment_method',
        id,
        organizationId,
        subjectPersonIds: [row.owner_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      const next = SavedPaymentMethodMachine.next(row.status, 'remove');
      const plans = await this.plansCharging(trx, organizationId, [id]);
      if (plans.has(id)) {
        throw errors.resourceConflict(
          'An installment plan is paid with this method. Choose another method for the plan first.',
          { code: 'PAYMENT_METHOD_IN_USE', installmentPlanIds: plans.get(id) },
        );
      }
      // SPK-PAY-007: a charge of this method still on its way is settled first.
      const live = await trx
        .selectFrom('payment_attempts')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('payment_method_id', '=', id)
        .where('status', 'in', [...LIVE_ATTEMPT_STATES])
        .executeTakeFirst();
      if (live) {
        throw errors.paymentOutcomeUnknown({
          code: 'PAYMENT_IN_PROGRESS',
          message: 'A payment with this method is still being confirmed. Remove it afterwards.',
          paymentAttemptId: live.id,
        });
      }
      const now = this.clock.now();
      await trx
        .updateTable('payment_methods')
        .set({ status: next, removed_at: now, is_default: false, revision: row.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      if (row.is_default) {
        // The most recently saved of the others becomes the default.
        const heir = await trx
          .selectFrom('payment_methods')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('owner_person_id', '=', personId)
          .where('status', '=', 'active')
          .orderBy('activated_at', 'desc')
          .orderBy('id')
          .forUpdate()
          .executeTakeFirst();
        if (heir) {
          await trx
            .updateTable('payment_methods')
            .set((eb) => ({ is_default: true, revision: eb('revision', '+', 1) }))
            .where('organization_id', '=', organizationId)
            .where('id', '=', heir.id)
            .execute();
        }
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'finance.remove_payment_method',
        targetType: 'payment_method',
        targetId: id,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        reason: input.reason,
        correlationId,
      });
      await this.outbox.enqueue(trx, FinanceEvents.paymentMethodRemoved, {
        organizationId,
        aggregateType: 'payment_method',
        aggregateId: id,
        correlationId,
        payload: { organizationId, paymentMethodId: id, ownerPersonId: personId },
      });
      return (await this.load(trx, organizationId, id)) as PaymentMethodRow;
    });
    // The vault is told afterwards; when it does not answer, the sweep tells it again.
    await this.removeAtProvider(removed);
    const current = (await this.load(this.db, organizationId, id)) as PaymentMethodRow;
    return this.viewOne(this.db, current);
  }

  async makeDefault(
    principal: Principal,
    id: string,
    input: MakeDefaultPaymentMethodInput,
    correlationId: string | null,
  ): Promise<SavedPaymentMethod> {
    const { organizationId, personId } = await this.requireSelf(
      principal,
      FinanceActions.manageOwnPaymentMethods,
      id,
    );
    const row = await this.uow.run(async ({ trx }) => {
      // Moves the default: ordered with set-up outcomes and removal (person lock first).
      await this.lockPerson(trx, organizationId, personId);
      const row = await this.loadOwn(trx, organizationId, personId, id);
      await this.authorization.require(principal, FinanceActions.manageOwnPaymentMethods, {
        type: 'payment_method',
        id,
        organizationId,
        subjectPersonIds: [row.owner_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, row.revision);
      if (row.status !== 'active') {
        throw errors.invalidTransition('SavedPaymentMethod', row.status, 'make_default');
      }
      if (row.is_default) return row;
      await trx
        .updateTable('payment_methods')
        .set((eb) => ({ is_default: false, revision: eb('revision', '+', 1) }))
        .where('organization_id', '=', organizationId)
        .where('owner_person_id', '=', personId)
        .where('is_default', '=', true)
        .execute();
      await trx
        .updateTable('payment_methods')
        .set({ is_default: true, revision: row.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', row.revision)
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'finance.make_default_payment_method',
        targetType: 'payment_method',
        targetId: id,
        beforeRevision: row.revision,
        afterRevision: row.revision + 1,
        reason: input.reason,
        correlationId,
      });
      return (await this.load(trx, organizationId, id)) as PaymentMethodRow;
    });
    return this.viewOne(this.db, row);
  }

  // -------------------------------------------------------------------------------------------
  // For the commands that charge (ObligationsService, CheckoutService, InstallmentsService)
  // -------------------------------------------------------------------------------------------

  /**
   * SPK-PAY-006, SPK-PAY-017: a plan's later payments are charged when nobody is there, so it needs
   * a card the provider keeps. Where cards cannot be saved, the answer says so instead of sending
   * the family to a step that does not exist.
   */
  async savedMethodRequired(organizationId: string, db?: Reader): Promise<DomainError> {
    const canSave = await this.capabilities.isEnabled(organizationId, CAPABILITY, db);
    return errors.resourceConflict(
      canSave
        ? 'A payment plan charges a saved card for the later payments. Save a card first, then choose it here.'
        : 'A payment plan needs a saved card, and cards cannot be saved here yet. Pay in full, or ask the front desk.',
      { code: 'SAVED_METHOD_REQUIRED' },
    );
  }

  /**
   * The saved method a customer pays with, inside the paying command's transaction. The method
   * must be the payer's own, the payer must be the person acting (staff never charge a saved
   * method: a card on file at the desk is not built), and it must be active. Needs the
   * capability: a charge of a saved method is a new commitment of it.
   */
  async requireOwnForPayment(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    paymentMethodId: string,
    payerPersonId: string,
  ): Promise<PaymentMethodRow> {
    await this.capabilities.require(organizationId, CAPABILITY, trx);
    if (!principal.personId || principal.personId !== payerPersonId) {
      throw errors.accessDenied('A saved payment method is used only by the person who saved it.');
    }
    const row = await trx
      .selectFrom('payment_methods')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', paymentMethodId)
      .forShare()
      .executeTakeFirst();
    if (!row || row.owner_person_id !== payerPersonId) {
      throw errors.protectedNotFound('payment method');
    }
    if (row.status !== 'active' || !row.provider_method_ref) {
      throw errors.resourceConflict('This payment method can no longer be used.', {
        code: 'PAYMENT_METHOD_NOT_ACTIVE',
        status: row.status,
      });
    }
    if (row.provider !== this.provider.name) {
      throw errors.resourceConflict(
        'This card was saved with an earlier payment service. Save it again, or pay another way.',
        { code: 'PAYMENT_METHOD_NOT_ACTIVE', status: row.status },
      );
    }
    return row;
  }

  /**
   * What a paying command charges: the payer's own saved method (`requireOwnForPayment`), a card
   * entered on the provider's own page, or the fake's one-time test token. The contract admits
   * exactly one of them.
   */
  async resolveForPayment(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    payerPersonId: string,
    input: { paymentMethodToken?: string; paymentMethodId?: string; cardPage?: true },
  ): Promise<{ paymentMethodRef: string; paymentMethodId: string | null }> {
    if (input.paymentMethodId) {
      const row = await this.requireOwnForPayment(
        trx,
        principal,
        organizationId,
        input.paymentMethodId,
        payerPersonId,
      );
      return { paymentMethodRef: row.provider_method_ref as string, paymentMethodId: row.id };
    }
    if (input.cardPage) return { paymentMethodRef: HOSTED_PAGE_METHOD_REF, paymentMethodId: null };
    if (!input.paymentMethodToken) throw errors.validation('A payment method is required.');
    return { paymentMethodRef: input.paymentMethodToken, paymentMethodId: null };
  }

  /**
   * The method an installment plan is authorized to charge, for a collection the system starts
   * (an existing commitment: no capability check). Null when it is no longer active, or another
   * provider keeps it.
   */
  async activeForCollection(
    trx: Trx,
    organizationId: string,
    paymentMethodId: string,
    payerPersonId: string,
  ): Promise<PaymentMethodRow | null> {
    const row = await trx
      .selectFrom('payment_methods')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', paymentMethodId)
      .where('owner_person_id', '=', payerPersonId)
      .where('provider', '=', this.provider.name)
      .forShare()
      .executeTakeFirst();
    return row && row.status === 'active' && row.provider_method_ref ? row : null;
  }

  // -------------------------------------------------------------------------------------------
  // Worker sweep: set-ups without an answer, removals the vault has not confirmed
  // -------------------------------------------------------------------------------------------

  private async removeAtProvider(row: PaymentMethodRow): Promise<boolean> {
    if (!row.provider_method_ref || row.status !== 'removed' || row.provider_removed_at) {
      return false;
    }
    // Another provider's vault cannot be asked; its card is no longer charged here either way.
    if (row.provider !== this.provider.name) return false;
    try {
      await this.provider.removeSavedMethod(row.provider_method_ref);
      // Confirmed from the vault's own list, not from the absence of an error.
      const held = await this.provider.listSavedMethods(
        await this.customers.known(row.organization_id, row.owner_person_id),
      );
      if (held.some((m) => m.methodReference === row.provider_method_ref)) return false;
    } catch (error) {
      this.logger.warn(
        `payment method ${row.id}: removal at the provider unanswered (${String(error)})`,
      );
      return false;
    }
    await this.uow.run(async ({ trx }) => {
      await trx
        .updateTable('payment_methods')
        .set((eb) => ({ provider_removed_at: this.clock.now(), revision: eb('revision', '+', 1) }))
        .where('organization_id', '=', row.organization_id)
        .where('id', '=', row.id)
        .where('provider_removed_at', 'is', null)
        .execute();
    });
    return true;
  }

  /**
   * Asks the provider again about set-ups that got no answer (by their idempotency key, so nothing
   * is vaulted twice) and repeats removals the vault did not confirm. A set-up the provider has no
   * record of after `reconcileAfterMinutes` never reached it and is recorded `failed`.
   */
  async sweep(limit = 50): Promise<{ settled: number; removedAtProvider: number }> {
    const cutoff = minutesFrom(this.clock.now(), -this.config.reconcileAfterMinutes);
    const unsettled = await this.db
      .selectFrom('payment_methods')
      .selectAll()
      .where('provider', '=', this.provider.name)
      .where((eb) =>
        eb.or([
          eb.and([eb('status', '=', 'unknown'), eb('unknown_since', '<=', cutoff)]),
          // A set-up whose process stopped before it recorded any answer.
          eb.and([eb('status', '=', 'pending'), eb('created_at', '<=', cutoff)]),
        ]),
      )
      .orderBy('created_at')
      .orderBy('id')
      .limit(limit)
      .execute();
    let settled = 0;
    const paused = new Map<string, boolean>();
    for (const row of unsettled) {
      let recovering = paused.get(row.organization_id);
      if (recovering === undefined) {
        recovering = await this.recovery.isActive(row.organization_id);
        paused.set(row.organization_id, recovering);
      }
      if (recovering) continue;
      // A page may stay open for a while: it is asked about every `reconcileAfterMinutes`.
      const last = this.askedAt.get(row.id);
      if (last !== undefined && last > cutoff.getTime()) continue;
      let found: Awaited<ReturnType<PaymentMethodsService['lookUp']>>;
      try {
        found = await this.lookUp(row);
      } catch (error) {
        this.logger.warn(`payment method ${row.id}: lookup unanswered (${String(error)})`);
        continue;
      }
      if (found.result?.status === 'requires_action') {
        if (this.askedAt.size > 10_000) this.askedAt.clear();
        this.askedAt.set(row.id, this.clock.now().getTime());
        continue;
      }
      this.askedAt.delete(row.id);
      const outcome: ProviderSaveMethodResult = found.result ?? {
        status: 'failed',
        failureReason: 'setup_not_received',
      };
      await this.uow.run(({ trx }) =>
        this.recordSetupOutcome(trx, row.organization_id, row.id, outcome, {
          makeDefault: found.makeDefault,
          actor: financeSystem(row.organization_id, 'finance.payment_methods'),
          correlationId: null,
        }),
      );
      settled += 1;
    }
    const removals = await this.db
      .selectFrom('payment_methods')
      .selectAll()
      .where('status', '=', 'removed')
      .where('provider', '=', this.provider.name)
      .where('provider_removed_at', 'is', null)
      .orderBy('updated_at')
      .orderBy('id')
      .limit(limit)
      .execute();
    let removedAtProvider = 0;
    for (const row of removals) {
      if (await this.removeAtProvider(row)) removedAtProvider += 1;
    }
    return { settled, removedAtProvider };
  }
}

/** The provider's brand word as the database keeps it: lower case letters, digits and `_`. */
function normalizeBrand(brand: string): string {
  const cleaned = brand
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, '_')
    .replace(/^[^a-z]+/u, '')
    .slice(0, 30);
  return cleaned.length >= 2 ? cleaned : 'card';
}
