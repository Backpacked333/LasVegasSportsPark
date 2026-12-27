import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CancelObligationInput,
  type ContributionRequest,
  type ContributionSummary,
  type CreateContributionRequestInput,
  type CreateObligationInput,
  type ListObligationsQuery,
  type Obligation,
  type Page,
  type PayContributionInput,
  type PayObligationInput,
  type PaymentOutcome,
  type Principal,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db, type PaymentStartedFrom } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  snapshotActor,
  type AuthorizationTargetInput,
  type Clock,
  type Trx,
  RecoveryMode,
} from '../../../kernel';
import { TEAM_ENTRY_QUERY_PORT, type TeamEntryQueryPort } from '../../competition';
import { PERSON_DIRECTORY_PORT, type PersonDirectoryPort } from '../../identity';
import { FinanceActions } from '../finance.actions';
import { FinanceEvents } from '../finance.events';
import {
  LIVE_ATTEMPT_STATES,
  afterKeysetAsc,
  decodeKeyset,
  iso,
  isoOrNull,
  keysetAt,
  keysetPage,
  organizationOf,
  outcomeUnknownDetails,
  staffAuthority,
  toLiveAttempt,
  toPaymentAttempt,
  toReceipt,
  type Reader,
  refuseDuringRecovery,
} from '../finance.shared';
import { FinanceCustomerScope } from './customer-scope';
import { MoneyFacts, type ObligationRow } from './money-facts.service';
import { PaymentMethodsService } from './payment-methods.service';
import { PaymentsService } from './payments.service';

/**
 * Obligations and team billing (SPK-PAY-004/005, SPK-AT-022). Three models: individual player
 * billing, one responsible team payer, or ONE team obligation with player contributions. A
 * contribution request is an invitation to pay toward that one obligation: it never copies the
 * debt, carries no amount owed, and grants no authority over anyone's account. Totals (amount,
 * received, allocated, remaining, excess) come from one consistent read; excess from concurrent
 * payments is held per the overpayment policy and stays visible.
 */
@Injectable()
export class ObligationsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(TEAM_ENTRY_QUERY_PORT) private readonly teamEntries: TeamEntryQueryPort,
    @Inject(PERSON_DIRECTORY_PORT) private readonly people: PersonDirectoryPort,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly facts: MoneyFacts,
    private readonly payments: PaymentsService,
    private readonly scope: FinanceCustomerScope,
    private readonly recovery: RecoveryMode,
    private readonly methods: PaymentMethodsService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------------------------

  /**
   * SPK-IAM-007 (R2-LIFECYCLES-02): the debtor subject is the surviving record when the debtor was
   * merged (its relationships and grants moved there), so the family reads the debt it still owes.
   */
  private async readTarget(obligation: ObligationRow): Promise<AuthorizationTargetInput> {
    return {
      type: 'obligation',
      id: obligation.id,
      organizationId: obligation.organization_id,
      subjectPersonIds: obligation.debtor_person_id
        ? [await this.scope.subjectOf(obligation.organization_id, obligation.debtor_person_id)]
        : [],
      teamEntryId: obligation.debtor_team_entry_id,
      protected: true,
    };
  }

  /**
   * Whether the principal is the obligation's responsible payer (SPK-PAY-004), the stored payer
   * resolved to its surviving record as `pay` resolves it (SPK-IAM-007). It is the person's own
   * standing, so it holds whatever staff roles they also have (R4-AUTHZ-TARGETS-05, SPK-IAM-001).
   */
  private async isResponsiblePayer(principal: Principal, obligation: ObligationRow) {
    if (!principal.personId || !obligation.responsible_payer_person_id) return false;
    if (obligation.responsible_payer_person_id === principal.personId) return true;
    const payer = await this.scope.subjectOf(
      obligation.organization_id,
      obligation.responsible_payer_person_id,
    );
    return payer === principal.personId;
  }

  /** Finance readers through a staff role (R4-AUTHZ-TARGETS-01): never a role label alone. */
  private financeReader(principal: Principal, obligation: ObligationRow): Promise<boolean> {
    return staffAuthority(this.authorization, principal, FinanceActions.readObligation, {
      type: 'obligation',
      organizationId: obligation.organization_id,
    });
  }

  /** The debtor (view), the team captain, the responsible payer, or finance readers. */
  private async requireRead(principal: Principal, obligation: ObligationRow): Promise<void> {
    // R4-AUTHZ-TARGETS-05: the responsible payer reads the debt they pay, whatever roles they hold.
    if (await this.isResponsiblePayer(principal, obligation)) return;
    await this.authorization.require(
      principal,
      FinanceActions.readObligation,
      await this.readTarget(obligation),
    );
  }

  /** Captains, responsible payers and staff see the contributions; nobody sees payers' accounts. */
  private async seesContributions(
    principal: Principal,
    obligation: ObligationRow,
  ): Promise<boolean> {
    if (obligation.mode !== 'team_with_contributions') return false;
    if (await this.financeReader(principal, obligation)) return true;
    if (await this.isResponsiblePayer(principal, obligation)) return true;
    const decision = await this.authorization.decide(
      principal,
      FinanceActions.requestContribution,
      {
        type: 'obligation',
        id: obligation.id,
        organizationId: obligation.organization_id,
        teamEntryId: obligation.debtor_team_entry_id,
      },
    );
    return decision.allowed;
  }

  async view(db: Reader, principal: Principal, obligation: ObligationRow): Promise<Obligation> {
    let contributions: ContributionSummary[] | null = null;
    if (await this.seesContributions(principal, obligation)) {
      const rows = await db
        .selectFrom('contribution_requests')
        .selectAll()
        .where('organization_id', '=', obligation.organization_id)
        .where('obligation_id', '=', obligation.id)
        .orderBy('created_at')
        .orderBy('id')
        .execute();
      contributions = rows.map((r) => ({
        id: r.id,
        requestedPersonId: r.requested_person_id,
        amountMinor: r.amount_minor,
        currency: r.currency,
        status: r.status,
        paidAt: isoOrNull(r.paid_at),
      }));
    }
    const live = await this.visibleLiveAttempt(db, principal, obligation);
    // Park UI redesign: when finance staff last reminded the debtor (staff readers only).
    let lastReminderAt: string | null = null;
    if (await this.financeReader(principal, obligation)) {
      const last = await db
        .selectFrom('payment_reminders')
        .select('requested_at')
        .where('organization_id', '=', obligation.organization_id)
        .where('obligation_id', '=', obligation.id)
        .orderBy('requested_at', 'desc')
        .limit(1)
        .executeTakeFirst();
      lastReminderAt = last ? iso(last.requested_at) : null;
    }
    return {
      id: obligation.id,
      debtor: {
        kind: obligation.debtor_kind,
        personId: obligation.debtor_person_id,
        teamEntryId: obligation.debtor_team_entry_id,
      },
      mode: obligation.mode,
      responsiblePayerPersonId: obligation.responsible_payer_person_id,
      source: { kind: obligation.source_kind, id: obligation.source_id },
      orderId: obligation.order_id,
      description: obligation.description,
      dueAt: iso(obligation.due_at),
      status: obligation.status,
      totals: await this.facts.obligationTotals(db, obligation),
      contributions,
      liveAttempt: live ? toLiveAttempt(live) : null,
      lastReminderAt,
      revision: obligation.revision,
      createdAt: iso(obligation.created_at),
    };
  }

  /**
   * FIN-01 (SPK-PAY-007): the payment on its way toward the obligation that the reader may see,
   * newest first: finance readers (through a staff role, R4-AUTHZ-TARGETS-01) see any; anyone
   * else sees their own, and outside the contributions model also the debt's own charges
   * (checkout, installment, a household member's payment), since they share the debt; a
   * contributing player's payment is never shown to anyone else, a captain who also holds some
   * other staff role included (SPK-PAY-004).
   */
  private async visibleLiveAttempt(db: Reader, principal: Principal, obligation: ObligationRow) {
    let q = db
      .selectFrom('payment_attempts')
      .selectAll()
      .where('organization_id', '=', obligation.organization_id)
      .where('obligation_id', '=', obligation.id)
      .where('status', 'in', [...LIVE_ATTEMPT_STATES]);
    if (!(await this.financeReader(principal, obligation))) {
      const self = principal.personId;
      if (obligation.mode === 'team_with_contributions') {
        if (!self) return undefined;
        q = q.where('payer_person_id', '=', self);
      }
    }
    return q.orderBy('created_at', 'desc').orderBy('id', 'desc').executeTakeFirst();
  }

  async get(principal: Principal, id: string): Promise<Obligation> {
    const organizationId = organizationOf(principal);
    const obligation = await this.facts.loadObligation(this.db, organizationId, id);
    if (!obligation) throw errors.protectedNotFound('obligation');
    await this.requireRead(principal, obligation);
    return this.view(this.db, principal, obligation);
  }

  async list(principal: Principal, query: ListObligationsQuery): Promise<Page<Obligation>> {
    const organizationId = organizationOf(principal);
    if (query.debtorPersonId) {
      await this.authorization.require(principal, FinanceActions.readObligation, {
        type: 'obligation',
        organizationId,
        subjectPersonIds: [query.debtorPersonId],
        protected: true,
      });
    } else if (query.teamEntryId) {
      await this.authorization.require(principal, FinanceActions.readObligation, {
        type: 'obligation',
        organizationId,
        teamEntryId: query.teamEntryId,
        protected: true,
      });
    } else if (
      // R4-AUTHZ-TARGETS-01: the organization-wide list is for finance readers' staff roles only.
      !(await staffAuthority(this.authorization, principal, FinanceActions.readObligation, {
        type: 'obligation',
        organizationId,
      }))
    ) {
      throw errors.validation('debtorPersonId or teamEntryId is required.');
    }
    if (
      query.payablePersonId &&
      !(await staffAuthority(this.authorization, principal, FinanceActions.readObligation, {
        type: 'obligation',
        organizationId,
      }))
    ) {
      // Whose fees a person could pay tells about their teams: desk and finance staff only.
      throw errors.accessDenied('Only staff look up what a person may pay for.', {
        action: FinanceActions.readObligation.id,
      });
    }
    // FIN-02 (§4.5): keyset pages in (due_at, id) order; the cursor names the last row, so rows
    // inserted meanwhile never shift a page.
    const cursor = decodeKeyset(query.cursor);
    let q = this.db
      .selectFrom('obligations')
      .selectAll()
      .select(keysetAt('obligations', 'due_at').as('cursor_at'))
      .where('organization_id', '=', organizationId)
      .orderBy('due_at')
      .orderBy('id')
      .limit(query.limit + 1);
    // SPK-IAM-007 (R2-LIFECYCLES-02): the debtor's debts include those of every record merged
    // into it; no obligation row is rewritten by a merge.
    if (query.debtorPersonId) {
      q = q.where(
        'debtor_person_id',
        'in',
        await this.scope.idsOf(organizationId, query.debtorPersonId),
      );
    }
    if (query.teamEntryId) q = q.where('debtor_team_entry_id', '=', query.teamEntryId);
    if (query.payablePersonId) {
      q = q.where('id', 'in', await this.payableIds(organizationId, query.payablePersonId));
    }
    if (query.status) q = q.where('status', '=', query.status);
    if (cursor) q = q.where(afterKeysetAsc('obligations', cursor, 'due_at'));
    const page = keysetPage(await q.execute(), query.limit);
    const items: Obligation[] = [];
    for (const row of page.rows) items.push(await this.view(this.db, principal, row));
    return { items, nextCursor: page.nextCursor };
  }

  /**
   * What an adult at the desk may pay for (SPK-PAY-004): their own debts, a debt they are the
   * responsible payer of, a team fee with a share asked of them, and the fees of a team they
   * captain. A selection of ids, so the caller's own order, page and status filter apply.
   */
  private async payableIds(organizationId: string, personId: string) {
    const ids = await this.scope.idsOf(organizationId, personId);
    const captained = new Set<string>();
    for (const id of ids) {
      const entries = await this.teamEntries.entriesOfPerson(organizationId, id, this.clock.now());
      for (const entry of entries) {
        if (entry.roles.includes('captain') || entry.roles.includes('co_captain')) {
          captained.add(entry.teamEntryId);
        }
      }
    }
    return this.db
      .selectFrom('obligations as payable')
      .select('payable.id')
      .where('payable.organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('payable.debtor_person_id', 'in', ids),
          eb('payable.responsible_payer_person_id', 'in', ids),
          ...(captained.size > 0 ? [eb('payable.debtor_team_entry_id', 'in', [...captained])] : []),
          eb.exists(
            eb
              .selectFrom('contribution_requests')
              .select('contribution_requests.id')
              .where('contribution_requests.organization_id', '=', organizationId)
              .whereRef('contribution_requests.obligation_id', '=', 'payable.id')
              .where('contribution_requests.requested_person_id', 'in', ids)
              .where('contribution_requests.status', '=', 'requested'),
          ),
        ]),
      );
  }

  // -------------------------------------------------------------------------------------------
  // POST /obligations (team fees and manual charges)
  // -------------------------------------------------------------------------------------------

  async create(
    principal: Principal,
    input: CreateObligationInput,
    correlationId: string | null,
  ): Promise<Obligation> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, FinanceActions.manageObligations, {
      type: 'obligation',
      organizationId,
    });
    return this.uow.run(async ({ trx }) => {
      // §5.8 / SPK-AT-028: an in-process create (a migration import apply) is refused during
      // recovery like the HTTP route, before anything is recorded (R3-DOCS-TRUTH-3-07).
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      let debtorPersonId: string | null = null;
      let debtorTeamEntryId: string | null = null;
      if (input.debtor.kind === 'person') {
        const person = await this.people.findPerson(organizationId, input.debtor.personId, trx);
        if (!person) throw errors.notFound('person', input.debtor.personId);
        debtorPersonId = person.id;
      } else {
        const entry = await this.teamEntries.findTeamEntry(
          organizationId,
          input.debtor.teamEntryId,
          trx,
        );
        if (!entry) throw errors.notFound('team entry', input.debtor.teamEntryId);
        debtorTeamEntryId = entry.id;
      }
      if (input.responsiblePayerPersonId) {
        const payer = await this.people.findPerson(
          organizationId,
          input.responsiblePayerPersonId,
          trx,
        );
        if (!payer) throw errors.notFound('person', input.responsiblePayerPersonId);
        if (payer.kind !== 'adult')
          throw errors.validation('The responsible payer must be an adult.');
      }
      let row: ObligationRow;
      try {
        row = await this.facts.createObligation(trx, {
          organizationId,
          debtorKind: input.debtor.kind,
          debtorPersonId,
          debtorTeamEntryId,
          mode: input.mode,
          responsiblePayerPersonId: input.responsiblePayerPersonId ?? null,
          sourceKind: input.source.kind,
          sourceId: input.source.id ?? null,
          orderId: null,
          installmentPlanId: null,
          description: input.description,
          amountMinor: input.amountMinor,
          currency: input.currency,
          dueAt: new Date(input.dueAt),
          actor: principal,
          correlationId,
        });
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.resourceConflict('This debtor already has an obligation for that source.', {
            code: 'DUPLICATE_OBLIGATION',
          });
        }
        throw error;
      }
      if (debtorTeamEntryId) {
        // R2-JOURNEYS-05 (SPK-COMP-004): the team entry names the latest obligation finance
        // recorded for it, in this transaction, so the workspace reference and the obligation
        // commit together. The status itself is read through FINANCIAL_CONDITIONS_PORT.
        await this.teamEntries.recordFinancialStatusRef(trx, {
          organizationId,
          teamEntryId: debtorTeamEntryId,
          obligationId: row.id,
          actor: principal,
          correlationId,
        });
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.manageObligations.id,
        targetType: 'obligation',
        targetId: row.id,
        afterRevision: 1,
        reason: input.reason ?? null,
        correlationId,
        details: {
          mode: input.mode,
          amountMinor: input.amountMinor,
          currency: input.currency,
          policyReferences: input.policyReferences ?? [],
        },
      });
      return this.view(trx, principal, row);
    });
  }

  /**
   * SPK-PAY-004, SPK-PAY-010: a fee staff recorded is no longer asked for, because it was entered
   * wrong or the team left. What is open is canceled and nobody is asked for a share of it any
   * more; what was paid stays paid (returning it is its own command). A corrected fee is a new
   * obligation: the canceled one no longer holds its source.
   */
  async cancel(
    principal: Principal,
    id: string,
    input: CancelObligationInput,
    correlationId: string | null,
  ): Promise<Obligation> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      await this.authorization.require(principal, FinanceActions.manageObligations, {
        type: 'obligation',
        id,
        organizationId,
      });
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      const obligation = await this.facts.loadObligation(trx, organizationId, id, true);
      if (!obligation) throw errors.protectedNotFound('obligation');
      if (obligation.source_kind !== 'team_fee' && obligation.source_kind !== 'manual') {
        // A registration's or a payment plan's balance ends with the registration or the plan.
        throw errors.resourceConflict(
          'This balance belongs to a registration or a payment plan; cancel it there.',
          { code: 'OBLIGATION_HAS_OWNER', sourceKind: obligation.source_kind },
        );
      }
      if (obligation.status !== 'open') {
        throw errors.resourceConflict('Nothing of this fee is open any more.', {
          code: 'OBLIGATION_NOT_OPEN',
          status: obligation.status,
        });
      }
      assertExpectedRevision(input.expectedRevision, obligation.revision);
      const live = await trx
        .selectFrom('payment_attempts')
        .select(['id', 'organization_id', 'status', 'purpose', 'payer_person_id'])
        .where('organization_id', '=', organizationId)
        .where('obligation_id', '=', obligation.id)
        .where('status', 'in', [...LIVE_ATTEMPT_STATES])
        .executeTakeFirst();
      if (live) {
        // SPK-PAY-007: money may be on its way; its outcome is known before the fee ends.
        throw errors.paymentOutcomeUnknown(
          await outcomeUnknownDetails(this.authorization, principal, live),
        );
      }
      const paidMinor = Number(obligation.allocated_minor);
      const canceledMinor = Number(obligation.amount_minor) - paidMinor;
      await this.facts.cancelObligation(trx, obligation, input.reason, principal, correlationId, {
        keepPaid: true,
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.manageObligations.id,
        targetType: 'obligation',
        targetId: obligation.id,
        beforeRevision: obligation.revision,
        afterRevision: obligation.revision + 1,
        reason: input.reason,
        correlationId,
        details: {
          event: 'canceled',
          canceledMinor,
          paidMinor,
          currency: obligation.currency,
          policyReferences: input.policyReferences ?? [],
        },
      });
      await this.outbox.enqueue(trx, FinanceEvents.obligationCanceled, {
        organizationId,
        aggregateType: 'obligation',
        aggregateId: obligation.id,
        correlationId,
        payload: {
          organizationId,
          obligationId: obligation.id,
          debtorKind: obligation.debtor_kind,
          debtorId: (obligation.debtor_person_id ?? obligation.debtor_team_entry_id) as string,
          canceledMinor,
          paidMinor,
          currency: obligation.currency,
        },
      });
      const row = await this.facts.loadObligation(trx, organizationId, id);
      if (!row) throw errors.internal('obligation vanished');
      return this.view(trx, principal, row);
    });
  }

  // -------------------------------------------------------------------------------------------
  // Contribution requests (SPK-PAY-004)
  // -------------------------------------------------------------------------------------------

  async requestContribution(
    principal: Principal,
    obligationId: string,
    input: CreateContributionRequestInput,
    correlationId: string | null,
  ): Promise<ContributionRequest> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const obligation = await this.facts.loadObligation(trx, organizationId, obligationId, true);
      if (!obligation) throw errors.protectedNotFound('obligation');
      await this.authorization.require(principal, FinanceActions.requestContribution, {
        type: 'obligation',
        id: obligationId,
        organizationId,
        teamEntryId: obligation.debtor_team_entry_id,
        protected: true,
      });
      if (obligation.mode !== 'team_with_contributions') {
        throw errors.validation(
          'Contributions are requested only toward a team obligation with contributions.',
        );
      }
      if (obligation.status !== 'open') {
        throw errors.invalidTransition('Obligation', obligation.status, 'request_contribution');
      }
      const memberships = await this.teamEntries.entriesOfPerson(
        organizationId,
        input.requestedPersonId,
        this.clock.now(),
        trx,
      );
      if (!memberships.some((m) => m.teamEntryId === obligation.debtor_team_entry_id)) {
        throw errors.validation('Contributions are requested from members of the team.', {
          code: 'NOT_A_TEAM_MEMBER',
        });
      }
      const id = newId();
      try {
        await trx
          .insertInto('contribution_requests')
          .values({
            id,
            organization_id: organizationId,
            obligation_id: obligationId,
            requested_person_id: input.requestedPersonId,
            requested_by: json(snapshotActor(principal)),
            requested_by_person_id: principal.personId,
            amount_minor: input.amountMinor,
            currency: obligation.currency,
            message: input.message ?? null,
            receipt_id: null,
            paid_at: null,
            canceled_at: null,
            cancel_reason: null,
          })
          .execute();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.resourceConflict('This player already has an open contribution request.', {
            code: 'CONTRIBUTION_ALREADY_REQUESTED',
          });
        }
        throw error;
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: FinanceActions.requestContribution.id,
        targetType: 'contribution_request',
        targetId: id,
        afterRevision: 1,
        correlationId,
        details: { obligationId, amountMinor: input.amountMinor },
      });
      await this.outbox.enqueue(trx, FinanceEvents.contributionRequested, {
        organizationId,
        aggregateType: 'contribution_request',
        aggregateId: id,
        correlationId,
        payload: {
          organizationId,
          contributionRequestId: id,
          obligationId,
          requestedPersonId: input.requestedPersonId,
          amountMinor: input.amountMinor,
          currency: obligation.currency,
        },
      });
      return this.contributionView(trx, organizationId, id);
    });
  }

  async contributionView(
    db: Reader,
    organizationId: string,
    id: string,
  ): Promise<ContributionRequest> {
    const row = await db
      .selectFrom('contribution_requests')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const obligation = (await this.facts.loadObligation(
      db,
      organizationId,
      row.obligation_id,
    )) as ObligationRow;
    return {
      id: row.id,
      obligationId: row.obligation_id,
      requestedPersonId: row.requested_person_id,
      amountMinor: row.amount_minor,
      currency: row.currency,
      message: row.message,
      status: row.status,
      paidAt: isoOrNull(row.paid_at),
      obligation: {
        description: obligation.description,
        totals: await this.facts.obligationTotals(db, obligation),
        status: obligation.status,
      },
      revision: row.revision,
      createdAt: iso(row.created_at),
    };
  }

  async getContribution(principal: Principal, id: string): Promise<ContributionRequest> {
    const organizationId = organizationOf(principal);
    const row = await this.db
      .selectFrom('contribution_requests')
      .innerJoin('obligations', (join) =>
        join
          .onRef('obligations.id', '=', 'contribution_requests.obligation_id')
          .onRef('obligations.organization_id', '=', 'contribution_requests.organization_id'),
      )
      .select([
        'contribution_requests.requested_person_id as requested_person_id',
        'obligations.debtor_team_entry_id as team_entry_id',
      ])
      .where('contribution_requests.organization_id', '=', organizationId)
      .where('contribution_requests.id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.protectedNotFound('contribution request');
    await this.authorization.require(principal, FinanceActions.readObligation, {
      type: 'contribution_request',
      id,
      organizationId,
      // SPK-IAM-007 (R2-LIFECYCLES-02): a contribution asked of a merged record is the survivor's,
      // as GET /me/contribution-requests lists it.
      subjectPersonIds: [await this.scope.subjectOf(organizationId, row.requested_person_id)],
      teamEntryId: row.team_entry_id,
      protected: true,
    });
    return this.contributionView(this.db, organizationId, id);
  }

  async payContribution(
    principal: Principal,
    id: string,
    input: PayContributionInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom = 'app',
  ): Promise<PaymentOutcome> {
    const organizationId = organizationOf(principal);
    await this.closeOwnOpenPage(
      principal,
      () => this.getContribution(principal, id).then((c) => c.obligationId),
      correlationId,
    );
    const attempt = await this.uow.run(async ({ trx }) => {
      const asked = await trx
        .selectFrom('contribution_requests')
        .select('obligation_id')
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (!asked) throw errors.protectedNotFound('contribution request');
      // Lock order everywhere: the fee, then its shares (a capture, the desk). The other way round,
      // money taken at the desk at this moment and this payment would each wait for the other.
      const obligation = await this.facts.loadObligation(
        trx,
        organizationId,
        asked.obligation_id,
        true,
      );
      const request = await trx
        .selectFrom('contribution_requests')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!request) throw errors.protectedNotFound('contribution request');
      await this.authorization.require(principal, FinanceActions.payContribution, {
        type: 'contribution_request',
        id,
        organizationId,
        // SPK-IAM-007 (R2-LIFECYCLES-02): paid under the survivor of a merged requested record.
        subjectPersonIds: [
          await this.scope.subjectOf(organizationId, request.requested_person_id, trx),
        ],
        protected: true,
      });
      if (request.status !== 'requested') {
        throw errors.invalidTransition('ContributionRequest', request.status, 'pay');
      }
      // SPK-PAY-004/005: a contribution pays toward an open team obligation; once the balance is
      // settled (or canceled, written off) nothing is charged. A capture racing the settlement is
      // still handled as visible overpayment (SPK-AT-022).
      if (!obligation || obligation.status !== 'open') {
        throw errors.invalidTransition(
          'Obligation',
          obligation?.status ?? 'missing',
          'pay_contribution',
        );
      }
      if (!principal.personId) throw errors.accessDenied();
      // SPK-PAY-017 (PA-16): a one-time token, or the payer's own saved method.
      const method = await this.methods.resolveForPayment(
        trx,
        principal,
        organizationId,
        principal.personId,
        input,
      );
      return this.payments.createAttemptInTrx(trx, {
        organizationId,
        purpose: 'contribution',
        obligationId: request.obligation_id,
        contributionRequestId: request.id,
        payerPersonId: principal.personId,
        amountMinor: request.amount_minor,
        currency: request.currency,
        paymentMethodRef: method.paymentMethodRef,
        paymentMethodId: method.paymentMethodId,
        startedFrom,
        actor: principal,
      });
    });
    return this.executeAndDescribe(principal, attempt.id, correlationId);
  }

  // -------------------------------------------------------------------------------------------
  // POST /obligations/{id}/payments
  // -------------------------------------------------------------------------------------------

  async pay(
    principal: Principal,
    obligationId: string,
    input: PayObligationInput,
    correlationId: string | null,
    startedFrom: PaymentStartedFrom = 'app',
  ): Promise<PaymentOutcome> {
    const organizationId = organizationOf(principal);
    await this.closeOwnOpenPage(principal, async () => obligationId, correlationId);
    const attempt = await this.uow.run(async ({ trx }) => {
      const obligation = await this.facts.loadObligation(trx, organizationId, obligationId, true);
      if (!obligation) throw errors.protectedNotFound('obligation');
      const subject =
        obligation.mode === 'individual'
          ? obligation.debtor_person_id
          : obligation.responsible_payer_person_id;
      await this.authorization.require(principal, FinanceActions.payObligation, {
        type: 'obligation',
        id: obligationId,
        organizationId,
        // SPK-IAM-007 (R2-LIFECYCLES-02): a merged debtor's debt is paid under the survivor.
        subjectPersonIds: subject ? [await this.scope.subjectOf(organizationId, subject, trx)] : [],
        // Only the contributions model lets the captain pay the team balance; one responsible
        // payer means exactly that person (SPK-PAY-004).
        teamEntryId:
          obligation.mode === 'team_with_contributions' ? obligation.debtor_team_entry_id : null,
        protected: true,
      });
      // §5.8 / SPK-AT-028: no payment attempt, and no provider call, during recovery
      // (R3-DOCS-TRUTH-3-07).
      await refuseDuringRecovery(this.recovery, organizationId, trx);
      if (obligation.status !== 'open') {
        throw errors.invalidTransition('Obligation', obligation.status, 'pay');
      }
      const remaining = obligation.amount_minor - obligation.allocated_minor;
      const amount = input.amountMinor ?? remaining;
      if (amount > remaining) {
        throw errors.validation('The payment exceeds the remaining balance.', {
          remainingMinor: remaining,
        });
      }
      // SPK-PAY-007, §4.7 invariant 5, §4.11: the checkout, the installment worker or another
      // payer may already be charging this debt (no second charge while that outcome is pending
      // or unknown), and a checkout still awaiting payment is paid through its own retry.
      await this.facts.assertPayableOutsideCheckout(trx, obligation, principal);
      if (!principal.personId) throw errors.accessDenied();
      // SPK-PAY-017 (PA-16): a one-time token, or the payer's own saved method.
      const method = await this.methods.resolveForPayment(
        trx,
        principal,
        organizationId,
        principal.personId,
        input,
      );
      return this.payments.createAttemptInTrx(trx, {
        organizationId,
        purpose: 'obligation',
        obligationId,
        orderId: obligation.order_id,
        payerPersonId: principal.personId,
        amountMinor: amount,
        currency: obligation.currency,
        paymentMethodRef: method.paymentMethodRef,
        paymentMethodId: method.paymentMethodId,
        startedFrom,
        actor: principal,
      });
    });
    return this.executeAndDescribe(principal, attempt.id, correlationId);
  }

  /**
   * SPK-PAY-007: a payer who starts again (another card, a saved card) first has their own open
   * card page for the same fee closed. Only their own: another payer's payment in progress keeps
   * refusing this one. Outside the transaction, which checks everything again.
   */
  async closeOwnOpenPage(
    principal: Principal,
    obligationId: () => Promise<string>,
    correlationId: string | null,
  ): Promise<void> {
    const own = await this.scope.selfIds(principal);
    if (own.length === 0) return;
    await this.payments.closeForAnotherPayment(
      organizationOf(principal),
      { obligationId: await obligationId() },
      own,
      correlationId,
    );
  }

  private async executeAndDescribe(
    principal: Principal,
    attemptId: string,
    correlationId: string | null,
  ): Promise<PaymentOutcome> {
    const organizationId = organizationOf(principal);
    const outcome = await this.payments.execute(organizationId, attemptId, correlationId);
    return this.describePayment(principal, outcome.attempt.id);
  }

  async describePayment(principal: Principal, attemptId: string): Promise<PaymentOutcome> {
    const organizationId = organizationOf(principal);
    const attempt = await this.payments.load(this.db, organizationId, attemptId);
    if (!attempt) throw errors.notFound('payment attempt', attemptId);
    const receipt = await this.db
      .selectFrom('receipts')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('payment_attempt_id', '=', attemptId)
      .executeTakeFirst();
    const credit = receipt
      ? await this.db
          .selectFrom('credits')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('source_kind', '=', 'overpayment')
          .where('source_id', '=', receipt.id)
          .executeTakeFirst()
      : undefined;
    const obligation = (await this.facts.loadObligation(
      this.db,
      organizationId,
      attempt.obligation_id as string,
    )) as ObligationRow;
    return {
      payment: toPaymentAttempt(attempt, await this.scope.selfIds(principal)),
      receipt: receipt ? toReceipt(receipt) : null,
      obligation: await this.view(this.db, principal, obligation),
      overpaymentCreditId: credit?.id ?? null,
    };
  }

  /** Used by cash tenders and staff tools: the obligation row for a command (locked). */
  async lockOpen(trx: Trx, organizationId: string, id: string): Promise<ObligationRow> {
    const obligation = await this.facts.loadObligation(trx, organizationId, id, true);
    if (!obligation) throw errors.protectedNotFound('obligation');
    if (obligation.status !== 'open') {
      throw errors.invalidTransition('Obligation', obligation.status, 'pay');
    }
    return obligation;
  }
}
