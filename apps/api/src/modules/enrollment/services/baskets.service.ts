import { Inject, Injectable } from '@nestjs/common';
import {
  DomainError,
  errors,
  newId,
  type AddBasketLineInput,
  type Basket,
  type BasketLine,
  type CapabilityId,
  type CompleteBasketInput,
  type CreateBasketInput,
  type EligibilityOverride,
  type EligibilityResult,
  type HoldBasketInput,
  type OfferingSession,
  type PriceSnapshot,
  type Principal,
  type RegistrationEligibilityReason,
  type RegistrationIntent,
  type ReleaseBasketInput,
  type RemoveBasketLineInput,
} from '@sportspark/contracts';
import { json, type BasketsTable, type Db } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  CapabilityService,
  DATABASE,
  OperationsService,
  Outbox,
  UnitOfWork,
  assertExpectedRevision,
  type Clock,
  type Trx,
} from '../../../kernel';
import {
  OFFERING_LOOKUP_PORT,
  type OfferingLookupPort,
  type OfferingSnapshot,
} from '../../catalog';
import type { PersonSummary } from '../../identity';
import { EnrollmentActions } from '../enrollment.actions';
import { EnrollmentEvents } from '../enrollment.events';
import type { BasketPort } from '../enrollment.ports';
import {
  assistedBy,
  awaitsApproval,
  lineOwesNothing,
  minutesFrom,
  organizationOf,
  owesNothing,
  registrantSnapshot,
  resolveCustomerPayer,
  toBasket,
  toBasketLine,
  toHold,
  withSavepoint,
  type BasketLineRow,
  type Reader,
  requireOverNamedPersons,
} from '../enrollment.shared';
import { missingAcknowledgments } from '../eligibility/registration-eligibility';
import {
  BOOKING_INTENTS,
  INTENT_CAPABILITIES,
  SESSION_INTENT_COMMANDS,
  SINGLE_ENTITLEMENT_INTENTS,
} from '../enrollment.policy';
import { ApplicationsService } from './applications.service';
import { CapacityService, type HoldRow } from './capacity.service';
import { CatalogSessions } from './catalog-sessions';
import { DeskReservationStore } from './desk-reservation.store';
import { EnrollmentsService } from './enrollments.service';
import { EnrollmentFacilityScope } from './facility-scope';
import { RegistrationEvaluator, type Evaluation } from './registration-evaluator';
import { EMPTY_SELECTION, RegistrationExtras, type ResolvedSelection } from './registration-extras';
import { UniformOrdersService } from './uniform-orders.service';

export type BasketRow = Selectable<BasketsTable>;

/** What the family settles by signing in the app: a form or a waiver (SPK-REG-009, SPK-REG-011). */
const SIGNATURE_ACTIONS: readonly string[] = ['complete_acknowledgment', 'accept_waiver'];
const asksForSignature = (reason: RegistrationEligibilityReason): boolean =>
  SIGNATURE_ACTIONS.includes(reason.requiredAction);

/**
 * Household baskets (SPK-REG-004, SPK-REG-005/006 holds, SPK-REG-007 approval before payment,
 * SPK-REG-009 assisted registration, SPK-AT-001/004/005/006). Each line keeps its own participant,
 * entitlement, eligibility result, price snapshot, policy references and enrollment outcome.
 * Holding a basket acquires a server-owned hold on every required pool and creates the pending
 * enrollments in one transaction; finance commits the holds after payment facts, or the basket
 * completes here when nothing is owed.
 *
 * Proposed amendments PA-03 and PA-07 (SPK-PAY-014, SPK-REG-012; `RegistrationExtras`): a line may
 * name a price tier, the days chosen under it, add-ons and a uniform size. With their capability
 * off those fields are refused and a line behaves exactly as before.
 */
@Injectable()
export class BasketsService implements BasketPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly operations: OperationsService,
    private readonly evaluator: RegistrationEvaluator,
    private readonly applications: ApplicationsService,
    private readonly capacity: CapacityService,
    private readonly enrollments: EnrollmentsService,
    private readonly sessions: CatalogSessions,
    @Inject(OFFERING_LOOKUP_PORT) private readonly offerings: OfferingLookupPort,
    private readonly scope: EnrollmentFacilityScope,
    private readonly capabilities: CapabilityService,
    private readonly extras: RegistrationExtras,
    private readonly uniforms: UniformOrdersService,
    private readonly deskReservations: DeskReservationStore,
  ) {}

  /**
   * ENR-10 (DEC-016): every line of a Package G intent needs its capability switch now — when it
   * is added, held, completed, or its checkout starts — so disabling a capability stops new sales
   * before any payment attempt. Release, cancellation, expiry and payment outcomes never check.
   */
  async assertLinesCapable(
    trx: Trx,
    organizationId: string,
    lines: ReadonlyArray<{ intent: BasketLine['intent']; outcome?: BasketLine['outcome'] }>,
  ): Promise<void> {
    const needed = new Set<CapabilityId>();
    for (const line of lines) {
      if (line.outcome === 'failed' || line.outcome === 'released') continue;
      const capability = INTENT_CAPABILITIES[line.intent];
      if (capability) needed.add(capability);
    }
    for (const capability of [...needed].sort()) {
      await this.capabilities.require(organizationId, capability, trx);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Reads and views
  // -------------------------------------------------------------------------------------------

  async load(
    db: Reader,
    organizationId: string,
    id: string,
    forUpdate = false,
  ): Promise<BasketRow | undefined> {
    let q = db
      .selectFrom('baskets')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id);
    if (forUpdate) q = q.forUpdate();
    return q.executeTakeFirst();
  }

  /**
   * §4.3, §4.14: the facilities of a basket's lines (their offerings'). A basket is acted on and
   * read at its lines' facilities; one with no line yet is organization-wide.
   */
  async lineFacilities(trx: Trx | undefined, organizationId: string, basketId: string) {
    const lines = await (trx ?? this.db)
      .selectFrom('basket_lines')
      .select('offering_id')
      .where('organization_id', '=', organizationId)
      .where('basket_id', '=', basketId)
      .execute();
    return this.scope.facilitiesOf(
      organizationId,
      lines.map((l) => l.offering_id),
      trx,
    );
  }

  async lineRows(db: Reader, organizationId: string, basketId: string): Promise<BasketLineRow[]> {
    return db
      .selectFrom('basket_lines')
      .leftJoin('applications', (join) =>
        join
          .onRef('applications.id', '=', 'basket_lines.application_id')
          .onRef('applications.organization_id', '=', 'basket_lines.organization_id'),
      )
      .selectAll('basket_lines')
      .select('applications.status as application_status')
      .where('basket_lines.organization_id', '=', organizationId)
      .where('basket_lines.basket_id', '=', basketId)
      .orderBy('basket_lines.sequence')
      .execute();
  }

  async view(db: Reader, organizationId: string, row: BasketRow): Promise<Basket> {
    const lineRows = await this.lineRows(db, organizationId, row.id);
    const kinds = new Map<string, string | null>();
    for (const line of lineRows) {
      if (!kinds.has(line.offering_id)) {
        const snapshot = await this.offerings.getOffering(
          organizationId,
          line.offering_id,
          this.clock.now(),
          db as Trx,
        );
        kinds.set(line.offering_id, snapshot?.offering.kind ?? null);
      }
    }
    // SPK-PAY-014, SPK-REG-012: the add-ons and uniform each line chose (none for most lines).
    const decorations = await this.extras.decorations(db, organizationId, lineRows);
    const lines: BasketLine[] = lineRows.map((line) =>
      toBasketLine({
        ...line,
        offering_kind: kinds.get(line.offering_id) ?? null,
        addons: decorations.get(line.id)?.addons ?? [],
        uniform: decorations.get(line.id)?.uniform ?? null,
      }),
    );
    const holds = await this.capacity.holdsOfBasket(db, organizationId, row.id);
    // SPK-REG-006: how the family pays at the front desk, when they reserved it that way.
    const deskReservation = await this.deskReservations.latest(db, organizationId, row.id);
    return toBasket(row, lines, holds.map(toHold), deskReservation);
  }

  async getBasket(organizationId: string, basketId: string, trx?: Trx): Promise<Basket | null> {
    const db = trx ?? this.uow.reader();
    const row = await this.load(db, organizationId, basketId);
    return row ? this.view(db, organizationId, row) : null;
  }

  async get(principal: Principal, id: string): Promise<Basket> {
    const organizationId = organizationOf(principal);
    const row = await this.load(this.db, organizationId, id);
    if (!row) throw errors.protectedNotFound('basket');
    await this.scope.requireAt(
      principal,
      EnrollmentActions.readBasket,
      {
        type: 'basket',
        id,
        organizationId,
        subjectPersonIds: [row.owner_person_id],
        protected: true,
      },
      await this.lineFacilities(undefined, organizationId, id),
      'any',
    );
    const basket = await this.view(this.db, organizationId, row);
    return {
      ...basket,
      lines:
        row.status === 'open'
          ? await this.withCurrentEligibility(organizationId, basket)
          : await this.withCurrentSignatures(organizationId, basket),
    };
  }

  /**
   * SPK-REG-002, SPK-REG-009: an open basket shows the eligibility of now, not of the moment its
   * lines were added: a parent signs a form or accepts a waiver on another device while the desk has
   * the basket open. Read only, with the facts and the override rule a hold uses; the stored result
   * stays as the record of the add, and the hold still evaluates again before it takes a place.
   */
  private async withCurrentEligibility(
    organizationId: string,
    basket: Basket,
  ): Promise<BasketLine[]> {
    const current = await this.currentResults(organizationId, basket.id);
    return basket.lines.map((line) => ({
      ...line,
      eligibility: current.get(line.id) ?? line.eligibility,
    }));
  }

  /**
   * SPK-REG-009, SPK-REG-006: a waiver that only warns lets a place be held before it is signed, and
   * the family signs it before staff take the money at the desk. A held line keeps the result of its
   * hold; only what was still to be signed then is read again, so a signed waiver is not asked for,
   * and what matters before a hold only (registration closed since) is not brought up afterwards.
   */
  private async withCurrentSignatures(
    organizationId: string,
    basket: Basket,
  ): Promise<BasketLine[]> {
    const waiting = basket.lines.filter(
      (line) =>
        (line.outcome === 'held' || line.outcome === 'confirmed') &&
        line.eligibility?.reasons.some(asksForSignature),
    );
    if (waiting.length === 0) return basket.lines;
    const current = await this.currentResults(
      organizationId,
      basket.id,
      new Set(waiting.map((line) => line.id)),
    );
    return basket.lines.map((line) => {
      const now = current.get(line.id);
      if (!now || !line.eligibility) return line;
      const kept = line.eligibility.reasons.filter((r) => !asksForSignature(r));
      const unsigned = now.reasons
        .filter(asksForSignature)
        // The place is taken: a signature still missing asks, it no longer stops anything.
        .map((r) => (r.severity === 'blocking' ? { ...r, severity: 'warning' as const } : r));
      return {
        ...line,
        eligibility: {
          ...line.eligibility,
          reasons: [...kept, ...unsigned],
          alternatives:
            unsigned.length > 0
              ? line.eligibility.alternatives
              : line.eligibility.alternatives.filter((a) => a.kind !== 'complete_acknowledgment'),
        },
      };
    });
  }

  /** Each line's eligibility now, by line id: the facts and the override rule a hold uses. */
  private async currentResults(
    organizationId: string,
    basketId: string,
    only?: ReadonlySet<string>,
  ): Promise<Map<string, EligibilityResult>> {
    const rows = (await this.lineRows(this.db, organizationId, basketId)).filter(
      (line) => !only || only.has(line.id),
    );
    const sessions = await this.sessions.many(
      organizationId,
      rows.map((l) => ({ offeringId: l.offering_id, sessionId: l.session_id })),
    );
    const current = new Map<string, EligibilityResult>();
    for (const line of rows) {
      const person = await this.evaluator.participantOrNull(
        undefined,
        organizationId,
        line.participant_person_id,
      );
      if (!person) continue;
      const evaluation = await this.evaluator.evaluate(undefined, organizationId, {
        snapshot: await this.evaluator.snapshot(undefined, organizationId, line.offering_id),
        person,
        intent: line.intent,
        teamEntryId: line.team_entry_id,
        session: line.session_id ? (sessions.get(line.session_id) ?? null) : undefined,
      });
      const application = line.application_id
        ? await this.applications.load(this.db, organizationId, line.application_id)
        : undefined;
      const scope = this.scopedOverride(application, line, evaluation.result);
      current.set(line.id, this.resultWithOverride(evaluation.result, scope));
    }
    return current;
  }

  /** The result as shown and stored: eligible by override where one covers every reason. */
  private resultWithOverride(
    result: EligibilityResult,
    scope: { overridden: boolean; covered: string[] },
  ): EligibilityResult {
    if (!scope.overridden) return result;
    const covered = new Set(scope.covered);
    return {
      ...result,
      eligible: true,
      overridden: true,
      // The reasons the override covers no longer block (as the override command records them).
      reasons: result.reasons.map((r) =>
        covered.has(r.code) && (r.severity === 'blocking' || r.severity === 'unknown')
          ? { ...r, severity: 'info' as const }
          : r,
      ),
    };
  }

  // -------------------------------------------------------------------------------------------
  // POST /baskets
  // -------------------------------------------------------------------------------------------

  async create(
    principal: Principal,
    input: CreateBasketInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    // R3-TRACE-A-02 (SPK-REG-009): a basket is opened for another household only by a role holding
    // manage_basket; a staff member opening their own basket is the household adult.
    const staff = await this.scope.actsAsStaff(
      principal,
      EnrollmentActions.manageBasket,
      organizationId,
    );
    const ownerPersonId = input.ownerPersonId ?? (staff ? null : principal.personId);
    if (!ownerPersonId)
      throw errors.validation('ownerPersonId is required when staff open a basket.');
    return this.uow.run(async ({ trx }) => {
      const owner = await this.evaluator.participant(trx, organizationId, ownerPersonId);
      // R4-PRIVACY-03 (§4.10): another household's person reads as not found, and only an
      // authorized caller learns whether the owner is an adult.
      await requireOverNamedPersons(
        this.authorization,
        principal,
        EnrollmentActions.manageBasket,
        { type: 'basket', organizationId, subjectPersonIds: [owner.id] },
        [owner.id],
      );
      if (owner.kind !== 'adult')
        throw errors.validation('A basket belongs to an adult household member.');
      // §4.7 (1), SPK-REG-009: a customer names only themselves or the owner as payer.
      const payerPersonId =
        resolveCustomerPayer(staff, input.payerPersonId, [principal.personId, owner.id]) ??
        owner.id;
      if (payerPersonId !== owner.id)
        await this.evaluator.participant(trx, organizationId, payerPersonId);
      const id = newId();
      const now = this.clock.now();
      await trx
        .insertInto('baskets')
        .values({
          id,
          organization_id: organizationId,
          owner_person_id: owner.id,
          payer_person_id: payerPersonId,
          created_by: json(registrantSnapshot(principal, staff)),
          created_by_person_id: principal.personId,
          // SPK-REG-009: the staff actor is recorded separately from owner, payer and signer.
          assisted_by_person_id: assistedBy(principal, staff),
          fulfillment_mode: input.fulfillmentMode,
          partial_accepted_at: input.fulfillmentMode === 'partial' ? now : null,
          status: 'open',
          hold_expires_at: null,
          currency: null,
          order_ref: null,
          last_operation_id: null,
          checkout_started_at: null,
          fulfilled_at: null,
          released_at: null,
          release_reason: null,
        })
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.manageBasket.id,
        targetType: 'basket',
        targetId: id,
        afterRevision: 1,
        correlationId,
        details: {
          fulfillmentMode: input.fulfillmentMode,
          assistedByStaff: staff,
        },
      });
      return this.view(trx, organizationId, (await this.load(trx, organizationId, id))!);
    });
  }

  // -------------------------------------------------------------------------------------------
  // Lines
  // -------------------------------------------------------------------------------------------

  async addLine(
    principal: Principal,
    basketId: string,
    input: AddBasketLineInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    const session = await this.applications.sessionFor(
      organizationId,
      input.offeringId,
      input.sessionId,
    );
    // SPK-PAY-014: the offering's sessions, for a day selection and per-session add-ons; read
    // before the transaction and only while `price_tiers_addons` is on.
    const offeringSessions = await this.extras.sessionsBefore(organizationId, input.offeringId);
    return this.uow.run(async ({ trx }) => {
      const basket = await this.load(trx, organizationId, basketId, true);
      if (!basket) throw errors.protectedNotFound('basket');
      const facilityId = await this.scope.facilityOf(organizationId, input.offeringId, trx);
      // Authority over the household the basket belongs to and over the participant: an adult who
      // may register a child still cannot add lines to another household's basket (§4.7 (1)).
      // The basket first, so the participant check below never tells a caller about a basket
      // that is not theirs; then the participant, where another household's person reads as an
      // unknown one (R4-PRIVACY-03, §4.10).
      await this.authorization.require(principal, EnrollmentActions.manageBasket, {
        type: 'basket',
        id: basketId,
        organizationId,
        facilityId,
        subjectPersonIds: [basket.owner_person_id],
        protected: true,
      });
      const person = await this.evaluator.participant(
        trx,
        organizationId,
        input.participantPersonId,
      );
      await requireOverNamedPersons(
        this.authorization,
        principal,
        EnrollmentActions.manageBasket,
        {
          type: 'basket',
          id: basketId,
          organizationId,
          facilityId,
          subjectPersonIds: [...new Set([basket.owner_person_id, person.id])],
        },
        [person.id],
      );
      assertExpectedRevision(input.expectedRevision, basket.revision);
      if (basket.status !== 'open')
        throw errors.invalidTransition('Basket', basket.status, 'add_line');
      const ownCommand = SESSION_INTENT_COMMANDS[input.intent];
      if (ownCommand) {
        throw errors.validation(
          `A ${input.intent} registration has its own command: ${ownCommand}.`,
          {
            path: 'intent',
          },
        );
      }
      // ENR-10, SPK-COND-003: a rental or party exists only with its reservation and staffing.
      if (BOOKING_INTENTS.includes(input.intent)) {
        throw errors.validation(
          'A rental or party is requested with its space, equipment and staff: POST /v1/bookings.',
          { code: 'BOOKING_REQUIRED', path: 'intent' },
        );
      }
      if (SINGLE_ENTITLEMENT_INTENTS.includes(input.intent) && input.quantity !== 1) {
        throw errors.validation(`A ${input.intent.replaceAll('_', ' ')} line is one entitlement.`, {
          code: 'QUANTITY_ONE',
          path: 'quantity',
        });
      }
      return this.addLineInTrx(trx, organizationId, principal, basket, person, input, session, {
        correlationId,
        offeringSessions,
      });
    });
  }

  /**
   * The body of adding a line once the basket, participant and authority are settled: capability
   * gate, eligibility, the §4.7 invariant 2 duplicate check, the application, the price basis and
   * the line itself. Shared by POST /baskets/{id}/lines and the membership renewal (ENR-12).
   */
  async addLineInTrx(
    trx: Trx,
    organizationId: string,
    principal: Principal,
    basket: BasketRow,
    person: PersonSummary,
    input: AddBasketLineInput,
    session: OfferingSession | null | undefined,
    options: {
      correlationId: string | null;
      renewedFromEnrollmentId?: string | null;
      /** SPK-PAY-014: the offering's sessions, read before the transaction (`sessionsBefore`). */
      offeringSessions?: readonly OfferingSession[];
    },
  ): Promise<Basket> {
    const correlationId = options.correlationId;
    const basketId = basket.id;
    await this.assertLinesCapable(trx, organizationId, [{ intent: input.intent }]);
    // SPK-PAY-014 (PA-03), SPK-REG-012 (PA-07): the tier, days, add-ons and uniform the line
    // chose, each refused while its capability is off (DEC-016) and validated against catalog.
    const selection = await this.extras.resolve(
      trx,
      organizationId,
      input,
      options.offeringSessions ?? [],
    );
    const snapshot = await this.evaluator.snapshot(trx, organizationId, input.offeringId);
    // R3-TRACE-A-02: staff rules (reusing another adult's application, the assisted record) apply
    // to a role holding manage_basket at the offering's facility only.
    const staff = await this.scope.actsAsStaff(
      principal,
      EnrollmentActions.manageBasket,
      organizationId,
      snapshot.offering.facilityId,
    );
    const evaluation = await this.evaluator.evaluate(trx, organizationId, {
      snapshot,
      person,
      intent: input.intent,
      teamEntryId: input.teamEntryId ?? null,
      session,
    });
    const equivalence = this.evaluator.equivalence(snapshot, person.id, session?.id ?? null);
    if (await this.enrollments.findEquivalentActive(trx, organizationId, person.id, equivalence)) {
      throw errors.duplicateEntitlement(
        'An equivalent active registration already exists for this participant.',
        {
          participantPersonId: person.id,
          offeringId: snapshot.offering.id,
        },
      );
    }
    let application = await this.applications.findCurrent(
      trx,
      organizationId,
      snapshot.offering.id,
      person.id,
      [principal.personId, basket.owner_person_id, basket.payer_person_id],
    );
    if (
      application &&
      !staff &&
      application.submitted_by_person_id !== principal.personId &&
      application.submitted_by_person_id !== basket.owner_person_id &&
      application.payer_person_id !== basket.owner_person_id
    ) {
      // SPK-AT-004: another adult's application already covers this participant and offering. One
      // equivalent entitlement; the other registrant and payer are never revealed.
      throw errors.duplicateEntitlement(
        'An application for this participant and offering already exists.',
        {
          participantPersonId: person.id,
          offeringId: snapshot.offering.id,
        },
      );
    }
    // SPK-REG-002/007: never link a line to an application (or its override) of another intent.
    application = this.applications.forIntent(application, input.intent);
    if (!application) {
      application = await this.applications.createInTrx(trx, organizationId, {
        snapshot,
        person,
        intent: input.intent,
        evaluation,
        payerPersonId: basket.payer_person_id,
        teamEntryId: input.teamEntryId ?? null,
        sessionId: session?.id ?? null,
        notes: null,
        actor: principal,
        actingAsStaff: staff,
        correlationId,
      });
    }
    const price = await this.extras.priceSnapshot(trx, organizationId, {
      offering_id: snapshot.offering.id,
      participant_person_id: person.id,
      session_id: session?.id ?? null,
      price_tier_id: selection.tier?.id ?? null,
      selected_session_ids: selection.selectedSessionIds,
    });
    if (price && basket.currency && basket.currency !== price.currency) {
      throw errors.validation(`A basket holds one currency (${basket.currency}).`);
    }
    const last = await trx
      .selectFrom('basket_lines')
      .select((eb) => eb.fn.max('sequence').as('sequence'))
      .where('organization_id', '=', organizationId)
      .where('basket_id', '=', basketId)
      .executeTakeFirst();
    const lineId = newId();
    await trx
      .insertInto('basket_lines')
      .values({
        id: lineId,
        organization_id: organizationId,
        basket_id: basketId,
        sequence: (last?.sequence ?? 0) + 1,
        participant_person_id: person.id,
        offering_id: snapshot.offering.id,
        session_id: session?.id ?? null,
        team_entry_id: input.teamEntryId ?? null,
        intent: input.intent,
        quantity: input.quantity,
        application_id: application.id,
        trial_participation_id: null,
        entitlement_definition_id: snapshot.entitlementDefinition?.id ?? null,
        equivalence_key: equivalence,
        eligibility_result: json(evaluation.result),
        price_snapshot: price ? json(price) : null,
        policy_references: json(
          this.evaluator.policyReferences(snapshot, evaluation.approvalPolicy),
        ),
        requires_approval: evaluation.requiresApproval,
        enrollment_id: null,
        renewed_from_enrollment_id: options.renewedFromEnrollmentId ?? null,
        price_tier_id: selection.tier?.id ?? null,
        selected_session_ids: selection.selectedSessionIds,
        outcome: 'pending',
        outcome_reason: null,
      })
      .execute();
    await this.extras.write(trx, organizationId, lineId, snapshot.offering.id, selection);
    await trx
      .updateTable('baskets')
      .set({
        currency: basket.currency ?? price?.currency ?? null,
        revision: basket.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', basketId)
      .where('revision', '=', basket.revision)
      .execute();
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: EnrollmentActions.manageBasket.id,
      targetType: 'basket_line',
      targetId: lineId,
      afterRevision: 1,
      correlationId,
      details: {
        basketId,
        offeringId: snapshot.offering.id,
        intent: input.intent,
        applicationId: application.id,
        eligible: evaluation.result.eligible,
        priceRuleId: price?.priceRuleId ?? null,
        ...(selection.tier
          ? {
              priceTierId: selection.tier.id,
              selectedSessionIds: selection.selectedSessionIds,
            }
          : {}),
        ...(selection.addons.length > 0
          ? {
              addons: selection.addons.map(({ addon, sessionIds }) => ({
                addonId: addon.id,
                sessionIds,
              })),
            }
          : {}),
        ...(selection.uniform
          ? {
              uniform: {
                offeringUniformId: selection.uniform.uniform.id,
                size: selection.uniform.size,
              },
            }
          : {}),
      },
    });
    return this.view(trx, organizationId, (await this.load(trx, organizationId, basketId))!);
  }

  async removeLine(
    principal: Principal,
    basketId: string,
    lineId: string,
    input: RemoveBasketLineInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const basket = await this.load(trx, organizationId, basketId, true);
      if (!basket) throw errors.protectedNotFound('basket');
      const removed = await trx
        .selectFrom('basket_lines')
        .select('offering_id')
        .where('organization_id', '=', organizationId)
        .where('basket_id', '=', basketId)
        .where('id', '=', lineId)
        .executeTakeFirst();
      await this.authorization.require(principal, EnrollmentActions.manageBasket, {
        type: 'basket',
        id: basketId,
        organizationId,
        facilityId: await this.scope.facilityOf(organizationId, removed?.offering_id, trx),
        subjectPersonIds: [basket.owner_person_id],
        protected: true,
      });
      assertExpectedRevision(input.expectedRevision, basket.revision);
      if (basket.status !== 'open')
        throw errors.invalidTransition('Basket', basket.status, 'remove_line');
      const deleted = await trx
        .deleteFrom('basket_lines')
        .where('organization_id', '=', organizationId)
        .where('basket_id', '=', basketId)
        .where('id', '=', lineId)
        .executeTakeFirst();
      if (Number(deleted.numDeletedRows) === 0) throw errors.notFound('basket_line', lineId);
      await trx
        .updateTable('baskets')
        .set({ revision: basket.revision + 1 })
        .where('organization_id', '=', organizationId)
        .where('id', '=', basketId)
        .execute();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.manageBasket.id,
        targetType: 'basket_line',
        targetId: lineId,
        correlationId,
        details: { basketId, removed: true },
      });
      return this.view(trx, organizationId, (await this.load(trx, organizationId, basketId))!);
    });
  }

  // -------------------------------------------------------------------------------------------
  // POST /baskets/{id}/hold — SPK-REG-005/006, SPK-AT-004/005
  // -------------------------------------------------------------------------------------------

  async hold(
    principal: Principal,
    basketId: string,
    input: HoldBasketInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    const now = this.clock.now();
    const policy = this.evaluator.configuration;
    // Catalog sessions of session-scoped lines are read before the transaction (catalog service).
    const preview = await this.lineRows(this.db, organizationId, basketId);
    const sessions = await this.sessions.many(
      organizationId,
      preview.map((l) => ({ offeringId: l.offering_id, sessionId: l.session_id })),
    );
    // SPK-PAY-014: the sessions of each line's offering, for the pools of a day selection; read
    // before the transaction and only while `price_tiers_addons` is on.
    const offeringSessions = new Map<string, OfferingSession[]>();
    for (const offeringId of [...new Set(preview.map((l) => l.offering_id))]) {
      offeringSessions.set(
        offeringId,
        await this.extras.sessionsBefore(organizationId, offeringId),
      );
    }
    return this.uow.run(async ({ trx }) => {
      const basket = await this.load(trx, organizationId, basketId, true);
      if (!basket) throw errors.protectedNotFound('basket');
      // §4.3: a hold reserves places at every line's facility.
      await this.scope.requireAt(
        principal,
        EnrollmentActions.manageBasket,
        {
          type: 'basket',
          id: basketId,
          organizationId,
          subjectPersonIds: [basket.owner_person_id],
          protected: true,
        },
        await this.lineFacilities(trx, organizationId, basketId),
      );
      assertExpectedRevision(input.expectedRevision, basket.revision);
      if (basket.status !== 'open') throw errors.invalidTransition('Basket', basket.status, 'hold');
      const lines = await this.lineRows(trx, organizationId, basketId);
      if (lines.length === 0) throw errors.validation('The basket has no lines to hold.');
      // ENR-10 (DEC-016): a Package G line is held only while its capability is enabled.
      await this.assertLinesCapable(trx, organizationId, lines);
      await this.assertUnpaidPlaces(trx, organizationId, principal, basket, lines);
      const operationId = await this.operations.create(trx, {
        organizationId,
        kind: 'enrollment.hold_basket',
        requestedBy: principal,
        correlationId,
        input: { basketId, lines: lines.map((l) => l.id) },
        status: 'running',
        // §4.14: a household's basket outcome is read as the basket itself is (protected).
        readScope: {
          action: EnrollmentActions.readBasket,
          subjectPersonIds: [basket.owner_person_id],
        },
      });
      const expiresAt = minutesFrom(now, policy.holdMinutes);
      const holdIds: string[] = [];
      const enrollmentIds: string[] = [];
      const failures: Array<{ lineId: string; error: DomainError }> = [];
      // SPK-PAY-001: every line is re-priced at the hold instant; a basket holds one currency.
      let currency = basket.currency;
      for (const line of lines) {
        const run = () =>
          this.holdLine(
            trx,
            organizationId,
            basket,
            line,
            principal,
            expiresAt,
            sessions,
            currency,
            correlationId,
            offeringSessions.get(line.offering_id) ?? [],
          );
        if (basket.fulfillment_mode === 'partial') {
          try {
            const outcome = await withSavepoint(trx, `line_${line.sequence}`, run);
            holdIds.push(...outcome.holdIds);
            enrollmentIds.push(outcome.enrollmentId);
            currency = currency ?? outcome.currency;
          } catch (error) {
            if (!DomainError.is(error)) throw error;
            failures.push({ lineId: line.id, error });
            await trx
              .updateTable('basket_lines')
              .set((eb) => ({
                outcome: 'failed',
                outcome_reason: `${error.code}: ${error.message}`,
                revision: eb('revision', '+', 1),
              }))
              .where('organization_id', '=', organizationId)
              .where('id', '=', line.id)
              .execute();
          }
        } else {
          // SPK-REG-004 all-or-nothing (DEC-026): one failing line fails the whole basket.
          const outcome = await run();
          holdIds.push(...outcome.holdIds);
          enrollmentIds.push(outcome.enrollmentId);
          currency = currency ?? outcome.currency;
        }
      }
      if (enrollmentIds.length === 0) {
        const first = failures[0];
        if (first) throw first.error;
        throw errors.internal('no line could be held');
      }
      await trx
        .updateTable('baskets')
        .set({
          status: 'held',
          hold_expires_at: expiresAt,
          currency,
          last_operation_id: operationId,
          revision: basket.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', basketId)
        .where('revision', '=', basket.revision)
        .execute();
      const view = await this.view(
        trx,
        organizationId,
        (await this.load(trx, organizationId, basketId))!,
      );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.manageBasket.id,
        targetType: 'basket',
        targetId: basketId,
        beforeRevision: basket.revision,
        afterRevision: basket.revision + 1,
        correlationId,
        operationId,
        details: {
          holdIds,
          enrollmentIds,
          expiresAt: expiresAt.toISOString(),
          failedLines: failures.map((f) => f.lineId),
        },
      });
      await this.outbox.enqueue(trx, EnrollmentEvents.basketHeld, {
        organizationId,
        aggregateType: 'basket',
        aggregateId: basketId,
        correlationId,
        operationId,
        payload: {
          organizationId,
          basketId,
          holdIds,
          enrollmentIds,
          expiresAt: expiresAt.toISOString(),
          approvalPending: view.approvalPending,
        },
      });
      await this.operations.transition(trx, operationId, 'succeeded', {
        result: {
          basketId,
          holdIds,
          enrollmentIds,
          expiresAt: expiresAt.toISOString(),
          failedLines: failures.map((f) => ({ lineId: f.lineId, code: f.error.code })),
        },
      });
      return view;
    });
  }

  /**
   * SPK-REG-006, §4.14: one account cannot keep a program full with places it does not pay for.
   * A family's own baskets hold at most `maxUnpaidPlacesPerAccount` places together; what staff
   * hold for a family is not limited. The account lock makes concurrent holds count each other.
   */
  private async assertUnpaidPlaces(
    trx: Trx,
    organizationId: string,
    principal: Principal,
    basket: BasketRow,
    lines: readonly BasketLineRow[],
  ): Promise<void> {
    if (basket.assisted_by_person_id) return;
    if (
      await this.scope.actsAsStaff(
        principal,
        EnrollmentActions.manageBasket,
        organizationId,
        await this.lineFacilities(trx, organizationId, basket.id),
      )
    ) {
      return;
    }
    const limit = this.evaluator.configuration.maxUnpaidPlacesPerAccount;
    await this.deskReservations.lockAccount(trx, organizationId, basket.owner_person_id);
    const unpaid = await this.deskReservations.unpaidPlaces(
      trx,
      organizationId,
      basket.owner_person_id,
      { exceptBasketId: basket.id },
    );
    const wanted = lines.reduce((sum, line) => sum + line.quantity, 0);
    if (unpaid.places + wanted <= limit) return;
    throw errors.resourceConflict(
      unpaid.places > 0
        ? `You already hold ${unpaid.places} ${unpaid.places === 1 ? 'place that is' : 'places that are'} not paid yet, and up to ${limit} can be held at once. Pay for or give up the unpaid registrations first, or ask the front desk for help.`
        : `Up to ${limit} places can be held at once. Register fewer places, or ask the front desk for help.`,
      { code: 'UNPAID_PLACES_LIMIT', limit, unpaid: unpaid.places, basketIds: unpaid.basketIds },
    );
  }

  /**
   * §4.7 (1), §4.14, SPK-IAM-003/006: the actor still holds manage_basket (`register`) over the
   * basket owner and the line's participant now. Authority is read live, so a grant revoked or
   * suspended after the line was added stops the hold and the completion of that line.
   */
  private async assertLineAuthority(
    principal: Principal,
    organizationId: string,
    basket: BasketRow,
    line: { id: string; participant_person_id: string },
  ): Promise<void> {
    await this.authorization.require(principal, EnrollmentActions.manageBasket, {
      type: 'basket_line',
      id: line.id,
      organizationId,
      subjectPersonIds: [...new Set([basket.owner_person_id, line.participant_person_id])],
    });
  }

  /**
   * SPK-REG-002: an override covers the blocking (or unknown) reasons it recorded, for the intent
   * its application was made for, and nothing else. A reason that appears later (registration
   * closed or paused, the participant inactive, another intent) still blocks.
   */
  private scopedOverride(
    application: { status: string; intent: string; override: unknown } | undefined,
    line: BasketLineRow,
    result: EligibilityResult,
  ): { overridden: boolean; uncovered: RegistrationEligibilityReason[]; covered: string[] } {
    const failing = (r: RegistrationEligibilityReason) =>
      r.severity === 'blocking' || r.severity === 'unknown';
    const override = (application?.override ?? null) as EligibilityOverride | null;
    const honoured =
      !!override &&
      Array.isArray(override.originalReasons) &&
      (application?.status === 'accepted' || application?.status === 'awaiting_review') &&
      application?.intent === line.intent;
    const covered = new Set(
      honoured ? override.originalReasons.filter(failing).map((r) => r.code) : [],
    );
    const uncovered = result.reasons.filter((r) => failing(r) && !covered.has(r.code));
    return {
      overridden: !result.eligible && honoured && uncovered.length === 0,
      uncovered: honoured ? uncovered : result.reasons,
      covered: [...covered],
    };
  }

  /** Holds one line: fresh eligibility and acknowledgments, every required pool, one pending enrollment. */
  private async holdLine(
    trx: Trx,
    organizationId: string,
    basket: BasketRow,
    line: BasketLineRow,
    principal: Principal,
    expiresAt: Date,
    sessions: ReadonlyMap<string, OfferingSession>,
    currency: string | null,
    correlationId: string | null,
    offeringSessions: readonly OfferingSession[],
  ): Promise<{ holdIds: string[]; enrollmentId: string; currency: string | null }> {
    await this.assertLineAuthority(principal, organizationId, basket, line);
    const snapshot = await this.evaluator.snapshot(trx, organizationId, line.offering_id);
    const person = await this.evaluator.participant(
      trx,
      organizationId,
      line.participant_person_id,
    );
    const application = line.application_id
      ? await this.applications.load(trx, organizationId, line.application_id)
      : undefined;
    if (application && (application.status === 'declined' || application.status === 'withdrawn')) {
      throw errors.resourceConflict('The application for this line was declined or withdrawn.', {
        code: 'APPLICATION_CLOSED',
        lineId: line.id,
        applicationId: application.id,
        applicationStatus: application.status,
      });
    }
    const session = line.session_id ? (sessions.get(line.session_id) ?? null) : undefined;
    const evaluation = await this.evaluator.evaluate(trx, organizationId, {
      snapshot,
      person,
      intent: line.intent,
      teamEntryId: line.team_entry_id,
      session,
    });
    const scope = this.scopedOverride(application, line, evaluation.result);
    const overridden = scope.overridden;
    if (!evaluation.result.eligible && !overridden) {
      throw errors.eligibility('The participant is not eligible for this offering.', {
        lineId: line.id,
        participantPersonId: person.id,
        reasons: scope.uncovered,
        alternatives: evaluation.result.alternatives,
        overriddenReasonCodes: scope.covered,
      });
    }
    const missing = missingAcknowledgments(evaluation.result);
    if (missing.length > 0) {
      // SPK-REG-009: the guardian (or adult participant) signs through the catalog; staff never do.
      throw errors.missingAcknowledgment(
        'Required forms must be acknowledged before the place is held.',
        {
          lineId: line.id,
          participantPersonId: person.id,
          policyVersionIds: missing,
        },
      );
    }
    // SPK-PAY-014 (PA-03): the pools of the line's day selection and add-ons, with the tier,
    // days and capability checked again now. Nothing for a line without them.
    const selectionPools = await this.extras.poolsForHold(
      trx,
      organizationId,
      line,
      snapshot,
      offeringSessions,
      principal,
    );
    // SPK-REG-005, §4.7 invariant 3: a join_team line also takes a place in the roster-place pools
    // staff configured for the team entry it names, the constraint placement respects as well. A
    // line of chosen days counts on its sessions only, not on the offering-wide places.
    const pools = [
      ...(selectionPools.replacesOfferingPools
        ? []
        : this.capacity.poolsForIntent(
            await this.capacity.ensurePoolsForOffering(trx, organizationId, snapshot, principal),
            line.intent,
          )),
      ...(line.intent === 'join_team' && line.team_entry_id
        ? await this.capacity.teamEntryPools(trx, organizationId, line.team_entry_id)
        : []),
    ];
    // SPK-PAY-001/002, SPK-REG-004: the line is priced from the rule effective at the hold instant
    // (an open basket never expires, so the add-time snapshot may be stale).
    const price = await this.extras.priceSnapshot(trx, organizationId, line);
    if (price && currency && price.currency !== currency) {
      throw errors.validation(`A basket holds one currency (${currency}).`, { lineId: line.id });
    }
    // DEC-006 (proposed `waitlistFirst`): a free place goes to who waits for it. Where waiters
    // asked for a tier, days or add-ons, only those who wait on a pool this line would take a
    // place in are ahead of it (quality review M-2); otherwise everyone waiting, as before.
    if (
      this.evaluator.configuration.waitlistFirst &&
      (await this.extras.waitingAhead(trx, organizationId, snapshot, person.id, [
        ...pools.map((p) => p.id),
        ...selectionPools.extraPoolIds,
      ])) > 0
    ) {
      throw errors.capacityUnavailable(
        'Places of this offering are offered to its waitlist first.',
        {
          lineId: line.id,
          offeringId: snapshot.offering.id,
          waitlistFirst: true,
        },
      );
    }
    const holds = await this.capacity.acquireHolds(trx, organizationId, {
      pools: [
        ...pools.map((p) => ({ poolId: p.id, quantity: line.quantity })),
        ...selectionPools.extraPoolIds.map((poolId) => ({ poolId, quantity: 1 })),
      ],
      ownerKind: 'basket',
      ownerId: line.id,
      basketId: basket.id,
      actor: principal,
      expiresAt,
      correlationId,
    });
    const result = this.resultWithOverride(evaluation.result, scope);
    // What was missing when the line was added (a waiver) is settled: no decision is left for staff.
    if (application) {
      await this.applications.settleWhenEligible(
        trx,
        organizationId,
        application,
        evaluation,
        correlationId,
      );
    }
    const enrollment = await this.enrollments.createPending(trx, organizationId, {
      offeringId: snapshot.offering.id,
      participantPersonId: person.id,
      intent: line.intent,
      entitlementDefinitionId: snapshot.entitlementDefinition?.id ?? null,
      equivalenceKey: this.evaluator.equivalence(snapshot, person.id, line.session_id),
      payerPersonId: basket.payer_person_id,
      actor: principal,
      actingAsStaff: await this.scope.actsAsStaff(
        principal,
        EnrollmentActions.manageBasket,
        organizationId,
        snapshot.offering.facilityId,
      ),
      sourceApplicationId: application?.id ?? null,
      basketId: basket.id,
      basketLineId: line.id,
      trialParticipationId: line.trial_participation_id,
      renewedFromEnrollmentId: line.renewed_from_enrollment_id,
      priceTierId: line.price_tier_id,
      selectedSessionIds: line.selected_session_ids,
      priceSnapshot: price,
      policyReferences: this.evaluator.policyReferences(snapshot, evaluation.approvalPolicy),
      eligibilityResult: result,
      correlationId,
    });
    await this.orderUniformOfLine(trx, organizationId, line, enrollment.id, correlationId);
    await trx
      .updateTable('basket_lines')
      .set((eb) => ({
        outcome: 'held',
        enrollment_id: enrollment.id,
        eligibility_result: json(result),
        price_snapshot: price ? json(price) : null,
        requires_approval: evaluation.requiresApproval,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', line.id)
      .execute();
    return {
      holdIds: holds.map((h) => h.id),
      enrollmentId: enrollment.id,
      currency: price?.currency ?? null,
    };
  }

  /** SPK-REG-012 (PA-07): the uniform chosen on a line is ordered with its registration. */
  private async orderUniformOfLine(
    trx: Trx,
    organizationId: string,
    line: BasketLineRow,
    enrollmentId: string,
    correlationId: string | null,
  ): Promise<void> {
    const chosenUniform = await this.extras.uniformOfLine(trx, organizationId, line);
    if (!chosenUniform) return;
    await this.uniforms.order(trx, organizationId, {
      enrollmentId,
      basketLineId: line.id,
      offeringId: line.offering_id,
      participantPersonId: line.participant_person_id,
      teamEntryId: line.team_entry_id,
      uniform: chosenUniform.uniform,
      size: chosenUniform.size,
      charged: chosenUniform.charged,
      correlationId,
    });
  }

  // -------------------------------------------------------------------------------------------
  // Release, complete, expiry
  // -------------------------------------------------------------------------------------------

  async release(
    principal: Principal,
    basketId: string,
    input: ReleaseBasketInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const basket = await this.load(trx, organizationId, basketId, true);
      if (!basket) throw errors.protectedNotFound('basket');
      await this.scope.requireAt(
        principal,
        EnrollmentActions.manageBasket,
        {
          type: 'basket',
          id: basketId,
          organizationId,
          subjectPersonIds: [basket.owner_person_id],
          protected: true,
        },
        await this.lineFacilities(trx, organizationId, basketId),
      );
      assertExpectedRevision(input.expectedRevision, basket.revision);
      if (basket.status === 'checking_out') {
        // §4.11, SPK-PAY-007, SPK-AT-006: while a checkout runs, finance owns the basket. Money may
        // be moving, so only finance ends it (BasketPort.finishCheckout('abandoned') after the
        // checkout is aborted or expires with no attempt that can still capture, or on
        // compensation); the customer cancels the checkout of `orderRef` instead.
        throw errors.resourceConflict(
          'A checkout is in progress for this basket; cancel the checkout instead.',
          { code: 'CHECKOUT_IN_PROGRESS', orderRef: basket.order_ref },
        );
      }
      if (!['open', 'held'].includes(basket.status)) {
        throw errors.invalidTransition('Basket', basket.status, 'release');
      }
      await this.releaseInTrx(
        trx,
        organizationId,
        basket,
        input.reason,
        principal,
        correlationId,
        'released',
      );
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.manageBasket.id,
        targetType: 'basket',
        targetId: basketId,
        beforeRevision: basket.revision,
        afterRevision: basket.revision + 1,
        reason: input.reason,
        correlationId,
        details: { released: true },
      });
      return this.view(trx, organizationId, (await this.load(trx, organizationId, basketId))!);
    });
  }

  /** Cancels the pending enrollments (which releases their holds) and closes the basket. */
  async releaseInTrx(
    trx: Trx,
    organizationId: string,
    basket: BasketRow,
    reason: string,
    actor: Principal,
    correlationId: string | null,
    status: 'released' | 'expired' | 'abandoned',
    operationId: string | null = null,
  ): Promise<void> {
    const now = this.clock.now();
    const lines = await this.lineRows(trx, organizationId, basket.id);
    for (const line of lines) {
      if (line.enrollment_id) {
        const enrollment = await this.enrollments.load(
          trx,
          organizationId,
          line.enrollment_id,
          true,
        );
        if (enrollment && enrollment.status === 'pending') {
          await this.enrollments.cancelInTrx(
            trx,
            organizationId,
            enrollment,
            reason,
            actor,
            correlationId,
            null,
            'released',
            operationId,
          );
        }
      }
    }
    for (const hold of await this.capacity.holdsOfBasket(trx, organizationId, basket.id)) {
      if (hold.status === 'active')
        await this.capacity.releaseHoldRow(trx, organizationId, hold.id, reason, correlationId);
    }
    await trx
      .updateTable('baskets')
      .set({
        status,
        released_at: now,
        release_reason: reason,
        last_operation_id: operationId ?? basket.last_operation_id,
        revision: basket.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', basket.id)
      .where('revision', '=', basket.revision)
      .execute();
    // SPK-REG-006: the front-desk reservation ends with the places it named.
    await this.deskReservations.close(
      trx,
      organizationId,
      basket,
      status === 'expired' ? 'expire' : 'release',
      actor,
      reason,
      correlationId,
    );
    await this.outbox.enqueue(trx, EnrollmentEvents.basketReleased, {
      organizationId,
      aggregateType: 'basket',
      aggregateId: basket.id,
      correlationId,
      payload: { organizationId, basketId: basket.id, reason },
    });
  }

  /**
   * Hold-expiry follow-up (timer handler): a basket still `held` (no checkout started) expires and
   * frees its pending enrollments; a basket in `checking_out` keeps them for finance to confirm
   * (re-acquiring the place if still free) or fail (SPK-AT-006).
   */
  async onHoldExpired(
    trx: Trx,
    organizationId: string,
    hold: HoldRow,
    correlationId: string | null,
  ): Promise<void> {
    if (!hold.basket_id) return;
    const basket = await this.load(trx, organizationId, hold.basket_id, true);
    if (!basket || basket.status !== 'held') return;
    const system: Principal = {
      kind: 'system',
      organizationId,
      accountId: null,
      personId: null,
      staffRoles: [],
      facilityIds: [],
      sessionId: null,
      actorLabel: 'enrollment.expire_hold',
    };
    await this.releaseInTrx(
      trx,
      organizationId,
      basket,
      'hold_expired',
      system,
      correlationId,
      'expired',
    );
    await this.audit.record(trx, {
      organizationId,
      actor: system,
      action: 'enrollment.expire_basket',
      targetType: 'basket',
      targetId: basket.id,
      beforeRevision: basket.revision,
      afterRevision: basket.revision + 1,
      reason: 'hold_expired',
      correlationId,
      details: { holdId: hold.id },
    });
  }

  /** Completes a basket that owes nothing; paid baskets finish through the finance checkout (§4.11). */
  async complete(
    principal: Principal,
    basketId: string,
    input: CompleteBasketInput,
    correlationId: string | null,
  ): Promise<Basket> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const basket = await this.load(trx, organizationId, basketId, true);
      if (!basket) throw errors.protectedNotFound('basket');
      await this.scope.requireAt(
        principal,
        EnrollmentActions.manageBasket,
        {
          type: 'basket',
          id: basketId,
          organizationId,
          subjectPersonIds: [basket.owner_person_id],
          protected: true,
        },
        await this.lineFacilities(trx, organizationId, basketId),
      );
      assertExpectedRevision(input.expectedRevision, basket.revision);
      if (basket.status !== 'held')
        throw errors.invalidTransition('Basket', basket.status, 'complete');
      const current = await this.view(trx, organizationId, basket);
      this.assertPayable(current);
      await this.assertLinesCapable(trx, organizationId, current.lines);
      const held = current.lines.filter((l) => l.outcome === 'held');
      // §4.7 (1), SPK-IAM-003/006: authority over each participant is re-read before confirming.
      for (const line of held) {
        await this.assertLineAuthority(principal, organizationId, basket, {
          id: line.id,
          participant_person_id: line.participantPersonId,
        });
      }
      // SPK-PAY-001/002, §4.11: only a basket that owes nothing, counting approved fees and taxes,
      // at the hold and at the rule effective now, completes without the finance checkout.
      const now = this.clock.now();
      const owing: string[] = [];
      for (const line of held) {
        const priced: PriceSnapshot | null = await this.extras.priceSnapshot(
          trx,
          organizationId,
          {
            offering_id: line.offeringId,
            participant_person_id: line.participantPersonId,
            session_id: line.sessionId,
            price_tier_id: line.priceTierId,
            selected_session_ids: line.selectedSessionIds,
          },
          now,
        );
        // SPK-PAY-014, SPK-REG-012: a priced add-on or uniform is owed like the place itself.
        if (!lineOwesNothing(line) || !owesNothing(priced, line.quantity)) owing.push(line.id);
      }
      if (owing.length > 0) {
        throw errors.resourceConflict(
          'This basket owes a payment; complete it through the checkout.',
          {
            code: 'PAYMENT_REQUIRED',
            subtotalMinor: current.subtotalMinor,
            currency: current.currency,
            lineIds: owing,
          },
        );
      }
      const operationId = await this.operations.create(trx, {
        organizationId,
        kind: 'enrollment.complete_basket',
        requestedBy: principal,
        correlationId,
        input: { basketId },
        status: 'running',
        readScope: {
          action: EnrollmentActions.readBasket,
          subjectPersonIds: [basket.owner_person_id],
        },
      });
      const confirmed: string[] = [];
      for (const line of current.lines) {
        if (line.outcome !== 'held' || !line.enrollmentId) continue;
        await this.enrollments.confirmInTrx(trx, organizationId, line.enrollmentId, {
          actor: principal,
          correlationId,
          operationId,
        });
        confirmed.push(line.enrollmentId);
      }
      await this.markFulfilled(
        trx,
        organizationId,
        basket,
        confirmed,
        operationId,
        correlationId,
        principal,
      );
      await this.operations.transition(trx, operationId, 'succeeded', {
        result: { basketId, enrollmentIds: confirmed },
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: EnrollmentActions.manageBasket.id,
        targetType: 'basket',
        targetId: basketId,
        beforeRevision: basket.revision,
        afterRevision: basket.revision + 1,
        correlationId,
        operationId,
        details: { completed: true, enrollmentIds: confirmed },
      });
      return this.view(trx, organizationId, (await this.load(trx, organizationId, basketId))!);
    });
  }

  private async markFulfilled(
    trx: Trx,
    organizationId: string,
    basket: BasketRow,
    enrollmentIds: string[],
    operationId: string | null,
    correlationId: string | null,
    actor: Principal,
  ): Promise<void> {
    const lines = await this.lineRows(trx, organizationId, basket.id);
    const partial = lines.some((l) => l.outcome !== 'confirmed');
    await trx
      .updateTable('baskets')
      .set({
        status: partial ? 'partially_fulfilled' : 'fulfilled',
        fulfilled_at: this.clock.now(),
        last_operation_id: operationId ?? basket.last_operation_id,
        revision: basket.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', basket.id)
      .where('revision', '=', basket.revision)
      .execute();
    await this.deskReservations.close(
      trx,
      organizationId,
      basket,
      'pay',
      actor,
      null,
      correlationId,
    );
    await this.outbox.enqueue(trx, EnrollmentEvents.basketFulfilled, {
      organizationId,
      aggregateType: 'basket',
      aggregateId: basket.id,
      correlationId,
      operationId,
      payload: { organizationId, basketId: basket.id, enrollmentIds, partial },
    });
  }

  /**
   * SPK-REG-007: no payment is captured while a line awaits human approval. SPK-REG-004 / DEC-026:
   * an all-or-nothing basket is paid only while every line is still held (a line released or
   * failed after the hold, e.g. its application declined or its enrollment canceled, ends it), and
   * no basket is paid or completed with nothing left to fulfil.
   */
  assertPayable(basket: Basket): void {
    const awaiting = basket.lines.filter(awaitsApproval);
    if (awaiting.length > 0) {
      throw errors.resourceConflict('A line of this basket awaits human approval before payment.', {
        code: 'APPROVAL_PENDING',
        lineIds: awaiting.map((l) => l.id),
      });
    }
    const live = (l: BasketLine) => l.outcome === 'held' || l.outcome === 'confirmed';
    if (!basket.lines.some(live)) {
      throw errors.resourceConflict('No line of this basket is held any more; release it.', {
        code: 'NOTHING_HELD',
      });
    }
    const lost = basket.lines.filter((l) => !live(l));
    if (basket.fulfillmentMode === 'all_or_nothing' && lost.length > 0) {
      throw errors.resourceConflict(
        'A line of this all-or-nothing basket can no longer be fulfilled; release the basket.',
        { code: 'BASKET_INCOMPLETE', lineIds: lost.map((l) => l.id) },
      );
    }
    if (
      basket.holdExpiresAt &&
      new Date(basket.holdExpiresAt).getTime() <= this.clock.now().getTime()
    ) {
      throw errors.resourceConflict('The hold on this basket has expired.', {
        code: 'HOLD_EXPIRED',
      });
    }
  }

  // -------------------------------------------------------------------------------------------
  // BasketPort for the finance checkout coordinator (§4.11)
  // -------------------------------------------------------------------------------------------

  async startCheckout(
    trx: Trx,
    organizationId: string,
    basketId: string,
    orderRef: string,
    actor: Principal,
    operationId: string | null = null,
  ): Promise<Basket> {
    const basket = await this.load(trx, organizationId, basketId, true);
    if (!basket) throw errors.notFound('basket', basketId);
    if (basket.status === 'checking_out' && basket.order_ref === orderRef)
      return this.view(trx, organizationId, basket);
    if (basket.status !== 'held')
      throw errors.invalidTransition('Basket', basket.status, 'start_checkout');
    const current = await this.view(trx, organizationId, basket);
    this.assertPayable(current);
    await this.assertLinesCapable(trx, organizationId, current.lines);
    await trx
      .updateTable('baskets')
      .set({
        status: 'checking_out',
        order_ref: orderRef,
        checkout_started_at: this.clock.now(),
        last_operation_id: operationId ?? basket.last_operation_id,
        revision: basket.revision + 1,
      })
      .where('organization_id', '=', organizationId)
      .where('id', '=', basketId)
      .where('revision', '=', basket.revision)
      .execute();
    if (operationId) {
      // ENR-06 (§4.11 step 4, SPK-UX-001): every pending enrollment of the basket names the checkout.
      await trx
        .updateTable('enrollments')
        .set((eb) => ({ last_operation_id: operationId, revision: eb('revision', '+', 1) }))
        .where('organization_id', '=', organizationId)
        .where('basket_id', '=', basketId)
        .where('status', '=', 'pending')
        .execute();
    }
    await this.audit.record(trx, {
      organizationId,
      actor,
      action: 'enrollment.start_checkout',
      targetType: 'basket',
      targetId: basketId,
      beforeRevision: basket.revision,
      afterRevision: basket.revision + 1,
      operationId,
      details: { orderRef },
    });
    return this.view(trx, organizationId, (await this.load(trx, organizationId, basketId))!);
  }

  async assertPaymentPermitted(
    trx: Trx,
    organizationId: string,
    basketId: string,
  ): Promise<Basket> {
    const basket = await this.load(trx, organizationId, basketId);
    if (!basket) throw errors.notFound('basket', basketId);
    const current = await this.view(trx, organizationId, basket);
    if (!['held', 'checking_out'].includes(current.status)) {
      throw errors.invalidTransition('Basket', current.status, 'capture_payment');
    }
    this.assertPayable(current);
    // ENR-10 (DEC-016): checked again before any payment attempt of a Package G line.
    await this.assertLinesCapable(trx, organizationId, current.lines);
    return current;
  }

  async finishCheckout(
    trx: Trx,
    organizationId: string,
    basketId: string,
    outcome: 'fulfilled' | 'partially_fulfilled' | 'abandoned',
    actor: Principal,
    operationId: string | null = null,
  ): Promise<Basket> {
    const basket = await this.load(trx, organizationId, basketId, true);
    if (!basket) throw errors.notFound('basket', basketId);
    if (outcome === 'abandoned') {
      if (!['held', 'checking_out'].includes(basket.status))
        return this.view(trx, organizationId, basket);
      await this.releaseInTrx(
        trx,
        organizationId,
        basket,
        'checkout_abandoned',
        actor,
        null,
        'abandoned',
        operationId,
      );
    } else {
      if (basket.status === 'fulfilled' || basket.status === 'partially_fulfilled')
        return this.view(trx, organizationId, basket);
      const lines = await this.lineRows(trx, organizationId, basketId);
      await this.markFulfilled(
        trx,
        organizationId,
        basket,
        lines
          .filter((l) => l.outcome === 'confirmed' && l.enrollment_id)
          .map((l) => l.enrollment_id as string),
        operationId ?? basket.last_operation_id,
        null,
        actor,
      );
    }
    return this.view(trx, organizationId, (await this.load(trx, organizationId, basketId))!);
  }

  // -------------------------------------------------------------------------------------------
  // Baskets opened by other commands (waitlist acceptance, trial conversion, bookings)
  // -------------------------------------------------------------------------------------------

  async openForLine(
    trx: Trx,
    organizationId: string,
    input: {
      owner: PersonSummary;
      payerPersonId: string | null;
      actor: Principal;
      /** R3-TRACE-A-02 (SPK-REG-009): the actor acts on a staff role (`actsAsStaff`). */
      actingAsStaff: boolean;
      participant: PersonSummary;
      snapshot: OfferingSnapshot;
      intent: RegistrationIntent;
      sessionId: string | null;
      evaluation: Evaluation;
      applicationId: string | null;
      trialParticipationId?: string | null;
      /** ENR-13: an open, empty basket of the owner to use instead of a new one. */
      existingBasketId?: string | null;
      /** ENR-13: a booking line has no equivalence key (each booking is its own reservation). */
      noEquivalence?: boolean;
      /**
       * ENR-13 (SPK-COND-003): the line of a rental or party booking that `BookingsService` has
       * already reserved and staffed; the only caller that may open a `rental_request` or
       * `party_request` line.
       */
      forBooking?: boolean;
      /**
       * SPK-PAY-014, SPK-REG-012 (quality review M-2, M-4): the tier, days, add-ons and uniform
       * the line carries, already validated by `RegistrationExtras.resolve` (a waitlist entry's
       * request, a trial conversion's choices). Without one the line names none.
       */
      selection?: ResolvedSelection;
      correlationId: string | null;
    },
  ): Promise<{ basket: BasketRow; lineId: string }> {
    // CAPABILITIES-03, CAPABILITIES-04: every caller (waitlist acceptance, trial conversion, the
    // booking command) gets the checks POST /baskets/{id}/lines applies, so no path opens a line
    // its own command, its reservation or its capability switch would refuse.
    const ownCommand = SESSION_INTENT_COMMANDS[input.intent];
    if (ownCommand) {
      throw errors.validation(
        `A ${input.intent} registration has its own command: ${ownCommand}.`,
        {
          path: 'intent',
        },
      );
    }
    if (BOOKING_INTENTS.includes(input.intent) && !input.forBooking) {
      throw errors.validation(
        'A rental or party is requested with its space, equipment and staff: POST /v1/bookings.',
        { code: 'BOOKING_REQUIRED', path: 'intent' },
      );
    }
    await this.assertLinesCapable(trx, organizationId, [{ intent: input.intent }]);
    const now = this.clock.now();
    const basketId = input.existingBasketId ?? newId();
    const selection = input.selection ?? EMPTY_SELECTION;
    const price = await this.extras.priceSnapshot(trx, organizationId, {
      offering_id: input.snapshot.offering.id,
      participant_person_id: input.participant.id,
      session_id: input.sessionId,
      price_tier_id: selection.tier?.id ?? null,
      selected_session_ids: selection.selectedSessionIds,
    });
    if (!input.existingBasketId)
      await trx
        .insertInto('baskets')
        .values({
          id: basketId,
          organization_id: organizationId,
          owner_person_id: input.owner.id,
          payer_person_id: input.payerPersonId ?? input.owner.id,
          created_by: json(registrantSnapshot(input.actor, input.actingAsStaff)),
          created_by_person_id: input.actor.personId,
          assisted_by_person_id: assistedBy(input.actor, input.actingAsStaff),
          fulfillment_mode: 'all_or_nothing',
          partial_accepted_at: null,
          status: 'open',
          hold_expires_at: null,
          currency: price?.currency ?? null,
          order_ref: null,
          last_operation_id: null,
          checkout_started_at: null,
          fulfilled_at: null,
          released_at: null,
          release_reason: null,
        })
        .execute();
    if (input.existingBasketId && price) {
      await trx
        .updateTable('baskets')
        .set((eb) => ({ currency: eb.fn.coalesce('currency', eb.val(price.currency)) }))
        .where('organization_id', '=', organizationId)
        .where('id', '=', basketId)
        .execute();
    }
    const lineId = newId();
    await trx
      .insertInto('basket_lines')
      .values({
        id: lineId,
        organization_id: organizationId,
        basket_id: basketId,
        sequence: 1,
        participant_person_id: input.participant.id,
        offering_id: input.snapshot.offering.id,
        session_id: input.sessionId,
        team_entry_id: null,
        intent: input.intent,
        quantity: 1,
        application_id: input.applicationId,
        trial_participation_id: input.trialParticipationId ?? null,
        entitlement_definition_id: input.snapshot.entitlementDefinition?.id ?? null,
        equivalence_key: input.noEquivalence
          ? null
          : this.evaluator.equivalence(input.snapshot, input.participant.id, input.sessionId),
        eligibility_result: json(input.evaluation.result),
        price_snapshot: price ? json(price) : null,
        policy_references: json(
          this.evaluator.policyReferences(input.snapshot, input.evaluation.approvalPolicy),
        ),
        requires_approval: input.evaluation.requiresApproval,
        enrollment_id: null,
        price_tier_id: selection.tier?.id ?? null,
        selected_session_ids: selection.selectedSessionIds,
        outcome: 'pending',
        outcome_reason: null,
      })
      .execute();
    await this.extras.write(trx, organizationId, lineId, input.snapshot.offering.id, selection);
    void now;
    const basket = await this.load(trx, organizationId, basketId);
    if (!basket) throw errors.internal('basket vanished');
    return { basket, lineId };
  }

  /** Holds the single line of a basket opened by another command, reusing an existing active hold when given. */
  async holdOpenedBasket(
    trx: Trx,
    organizationId: string,
    basket: BasketRow,
    lineId: string,
    actor: Principal,
    actingAsStaff: boolean,
    existingHoldIds: readonly string[],
    expiresAt: Date,
    correlationId: string | null,
    /** SPK-PAY-014: the offering's sessions, read before the transaction (`sessionsBefore`). */
    offeringSessions: readonly OfferingSession[] = [],
  ): Promise<{ basket: BasketRow; enrollmentId: string }> {
    const line = (await this.lineRows(trx, organizationId, basket.id)).find((l) => l.id === lineId);
    if (!line) throw errors.internal('basket line vanished');
    // CAPABILITIES-03 (DEC-016): a Package G line is held only while its switch is on, whoever
    // holds it, before any hold moves to it.
    await this.assertLinesCapable(trx, organizationId, [line]);
    for (const holdId of existingHoldIds) {
      await this.capacity.reassignHold(
        trx,
        organizationId,
        holdId,
        { ownerKind: 'basket', ownerId: lineId, basketId: basket.id },
        expiresAt,
        correlationId,
      );
    }
    const snapshot = await this.evaluator.snapshot(trx, organizationId, line.offering_id);
    // SPK-PAY-014 (quality review M-2, M-3): the pools of the line's selection, as a basket hold
    // takes them. The holds moved to the line (a waitlist offer's) cover what the offer was made
    // for; a pool the selection needs and none of them covers (a session scheduled since the
    // offer) is held now, so the participant sits on every session they attend. Nothing for a
    // line without tier and add-ons.
    const selectionPools = await this.extras.poolsForHold(
      trx,
      organizationId,
      line,
      snapshot,
      offeringSessions,
      actor,
    );
    const newHoldIds: string[] = [];
    if (selectionPools.extraPoolIds.length > 0) {
      const covered = new Set<string>();
      for (const holdId of existingHoldIds) {
        const hold = await this.capacity.loadHold(trx, organizationId, holdId);
        if (hold) covered.add(hold.pool_id);
      }
      const uncovered = selectionPools.extraPoolIds.filter((poolId) => !covered.has(poolId));
      if (uncovered.length > 0) {
        const holds = await this.capacity.acquireHolds(trx, organizationId, {
          pools: uncovered.map((poolId) => ({ poolId, quantity: 1 })),
          ownerKind: 'basket',
          ownerId: line.id,
          basketId: basket.id,
          actor,
          expiresAt,
          correlationId,
        });
        newHoldIds.push(...holds.map((h) => h.id));
      }
    }
    const application = line.application_id
      ? await this.applications.load(trx, organizationId, line.application_id)
      : undefined;
    const enrollment = await this.enrollments.createPending(trx, organizationId, {
      offeringId: line.offering_id,
      participantPersonId: line.participant_person_id,
      intent: line.intent,
      entitlementDefinitionId: line.entitlement_definition_id,
      equivalenceKey: line.equivalence_key,
      payerPersonId: basket.payer_person_id,
      actor,
      actingAsStaff,
      sourceApplicationId: application?.id ?? null,
      basketId: basket.id,
      basketLineId: line.id,
      trialParticipationId: line.trial_participation_id,
      priceTierId: line.price_tier_id,
      selectedSessionIds: line.selected_session_ids,
      priceSnapshot: (line.price_snapshot as unknown as Basket['lines'][number]['price']) ?? null,
      policyReferences: this.evaluator.policyReferences(snapshot, null),
      eligibilityResult: line.eligibility_result as unknown as EligibilityResult,
      correlationId,
    });
    await this.orderUniformOfLine(trx, organizationId, line, enrollment.id, correlationId);
    await trx
      .updateTable('basket_lines')
      .set((eb) => ({
        outcome: 'held',
        enrollment_id: enrollment.id,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', organizationId)
      .where('id', '=', line.id)
      .execute();
    await trx
      .updateTable('baskets')
      .set({ status: 'held', hold_expires_at: expiresAt, revision: basket.revision + 1 })
      .where('organization_id', '=', organizationId)
      .where('id', '=', basket.id)
      .where('revision', '=', basket.revision)
      .execute();
    await this.outbox.enqueue(trx, EnrollmentEvents.basketHeld, {
      organizationId,
      aggregateType: 'basket',
      aggregateId: basket.id,
      correlationId,
      payload: {
        organizationId,
        basketId: basket.id,
        holdIds: [...existingHoldIds, ...newHoldIds],
        enrollmentIds: [enrollment.id],
        expiresAt: expiresAt.toISOString(),
        approvalPending: line.requires_approval && application?.status !== 'accepted',
      },
    });
    const updated = await this.load(trx, organizationId, basket.id);
    if (!updated) throw errors.internal('basket vanished');
    return { basket: updated, enrollmentId: enrollment.id };
  }
}
