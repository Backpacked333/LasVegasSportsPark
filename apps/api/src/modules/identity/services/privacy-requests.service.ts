import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  errors,
  newId,
  z,
  type AnswerPrivacyRequestInput,
  type AskPrivacyRequestInput,
  type ListPrivacyRequestsInput,
  type MyPrivacyRequests,
  type Page,
  type PersonalDataCopy,
  type Principal,
  type PrivacyOptions,
  type PrivacyRequest,
  type PrivacyRequestDetail,
  type PrivacyRequestSummary,
  type RecordPrivacyRequestInput,
  type StartPrivacyRequestInput,
  type WithdrawPrivacyRequestInput,
} from '@sportspark/contracts';
import { json, type Db, type PrivacyRequestScope, type PrivacyRequestsTable } from '@sportspark/db';
import { sql, type Selectable } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  DATABASE,
  MODULE_SETTINGS,
  OperationalExceptions,
  Outbox,
  PersonalDataRegistry,
  UnitOfWork,
  assertExpectedRevision,
  ensureUpdated,
  snapshotActor,
  type Clock,
  type PrivacyBlocker,
  type PrivacyScope,
  type Trx,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { IdentityEvents } from '../identity.events';
import { PrivacyRequestMachine, type PrivacyRequestEvent } from '../identity.machines';
import { IdentitySettings, type IdentitySettingsValue } from '../identity.settings';
import { displayNamesOf, iso, isoOrNull, lockPersonsForShare } from '../identity.shared';
import { resolveTodayItems } from '../today-items';
import { privacyRequestFinishedText } from './code-mail-drafts';
import { CodeMailsService } from './code-mails.service';
import { childrenOf, guardiansOf } from './guardians';
import { PeopleService } from './people.service';
import { RelationshipAuthority } from './relationship-authority.service';

export type PrivacyRequestRow = Selectable<PrivacyRequestsTable>;

const DAY_MS = 86_400_000;
/** The card on the general manager's Today, open while a request waits for an answer. */
export const PRIVACY_REQUEST_CATEGORY = 'identity.privacy_request';
/** The card for the system administrator once a deletion was reviewed. */
export const PRIVACY_ERASURE_CATEGORY = 'identity.privacy_erasure_due';
const OPEN_STATES = ['received', 'in_progress'] as const;
const ListCursor = z.object({ d: z.iso.datetime(), id: z.uuid() });

/**
 * Requests to delete or copy a person's data (§4.14, migration 0132). A person asks in the app or
 * at the desk; the request says who it is about and by when it is answered; the general manager
 * sees it on Today, checks that it is the right person asking and takes it on; the person reads its
 * status in the app. A deletion is then carried out by `PrivacyErasureService`, by a system
 * administrator; nothing is deleted on its own.
 */
@Injectable()
export class PrivacyRequestsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(MODULE_SETTINGS(IdentitySettings.module))
    private readonly settings: IdentitySettingsValue,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly exceptions: OperationalExceptions,
    private readonly personalData: PersonalDataRegistry,
    private readonly people: PeopleService,
    private readonly authority: RelationshipAuthority,
    private readonly codeMails: CodeMailsService,
  ) {}

  // -------------------------------------------------------------------------------------------
  // The person themselves
  // -------------------------------------------------------------------------------------------

  /** GET /v1/me/privacy-requests. */
  async mine(principal: Principal): Promise<MyPrivacyRequests> {
    const { organizationId, accountId } = this.accountOf(principal);
    const rows = await this.db
      .selectFrom('privacy_requests')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('requested_by_account_id', '=', accountId),
          ...(principal.personId ? [eb('requested_by_person_id', '=', principal.personId)] : []),
        ]),
      )
      .orderBy('requested_at', 'desc')
      .orderBy('id', 'desc')
      .limit(20)
      .execute();
    return {
      requests: await this.views(this.db, organizationId, rows),
      options: await this.options(this.db, organizationId, principal.personId),
    };
  }

  /** POST /v1/me/privacy-requests. Asking again while one is open answers with the open one. */
  async ask(
    principal: Principal,
    input: AskPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequest> {
    const { organizationId, accountId } = this.accountOf(principal);
    if (principal.personId) {
      await this.authorization.require(principal, IdentityActions.askPrivacyRequest, {
        type: 'person',
        id: principal.personId,
        organizationId,
        subjectPersonIds: [principal.personId],
        protected: true,
      });
    }
    return this.uow.run(async ({ trx }) => {
      const row = await this.create(
        trx,
        principal,
        {
          organizationId,
          accountId,
          personId: principal.personId,
          kind: input.kind,
          childPersonId: input.childPersonId,
          note: input.note ?? null,
          source: 'app',
          reason: null,
        },
        correlationId,
      );
      return this.view(trx, row);
    });
  }

  /** POST /v1/me/privacy-requests/{id}/withdraw: until it is finished, the person may take it back. */
  async withdraw(
    principal: Principal,
    id: string,
    input: WithdrawPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequest> {
    const { organizationId, accountId } = this.accountOf(principal);
    return this.uow.run(async ({ trx }) => {
      const row = await this.lock(trx, organizationId, id);
      const own =
        row !== null &&
        (row.requested_by_account_id === accountId ||
          (principal.personId !== null && row.requested_by_person_id === principal.personId));
      if (!row || !own) throw errors.protectedNotFound('privacy_request');
      assertExpectedRevision(input.expectedRevision, row.revision);
      const closed = await this.move(trx, principal, row, 'withdraw', {
        action: IdentityActions.askPrivacyRequest.id,
        reason: input.reason ?? null,
        correlationId,
      });
      return this.view(trx, closed);
    });
  }

  private async options(
    db: Db | Trx,
    organizationId: string,
    personId: string | null,
  ): Promise<PrivacyOptions> {
    const now = this.clock.now();
    const children = personId ? await this.childrenSeenBy(organizationId, personId, now) : [];
    const guardians = await guardiansOf(db, organizationId, children, now);
    const names = await displayNamesOf(db, organizationId, children);
    return {
      answeredWithinDays: this.settings.PRIVACY_REQUEST_DAYS,
      paymentsKeptYears: this.settings.PAYMENT_RECORDS_KEPT_YEARS,
      formsKeptUntilAge: this.settings.FORMS_KEPT_UNTIL_AGE,
      children: children.map((id) => ({
        personId: id,
        name: names.get(id) ?? '',
        deletedWithAccount: guardians.get(id)?.length === 1,
      })),
    };
  }

  // -------------------------------------------------------------------------------------------
  // Staff
  // -------------------------------------------------------------------------------------------

  /** GET /v1/privacy-requests: open ones by the day they are due, closed ones newest first. */
  async list(
    principal: Principal,
    query: ListPrivacyRequestsInput,
  ): Promise<Page<PrivacyRequestSummary>> {
    const organizationId = this.organizationOf(principal);
    await this.authorization.require(principal, IdentityActions.handlePrivacyRequest, {
      type: 'privacy_request',
      organizationId,
      protected: true,
    });
    const open = (query.state ?? 'open') === 'open';
    const cursor = decodeCursor(query.cursor, ListCursor);
    let rows = this.db
      .selectFrom('privacy_requests')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('status', open ? 'in' : 'not in', [...OPEN_STATES]);
    if (cursor) {
      rows = open
        ? rows.where(sql<boolean>`(due_at, id) > (${cursor.d}::timestamptz, ${cursor.id}::uuid)`)
        : rows.where(sql<boolean>`(due_at, id) < (${cursor.d}::timestamptz, ${cursor.id}::uuid)`);
    }
    const found = await rows
      .orderBy('due_at', open ? 'asc' : 'desc')
      .orderBy('id', open ? 'asc' : 'desc')
      .limit(query.limit + 1)
      .execute();
    const page = found.slice(0, query.limit);
    const last = page[page.length - 1];
    const views = await this.views(this.db, organizationId, page);
    const askers = await displayNamesOf(
      this.db,
      organizationId,
      page.flatMap((r) => (r.requested_by_person_id ? [r.requested_by_person_id] : [])),
    );
    return {
      items: page.map((row, i) => {
        return this.summary(row, views[i] as PrivacyRequest, askers);
      }),
      nextCursor:
        found.length > query.limit && last
          ? encodeCursor({ d: iso(last.due_at), id: last.id })
          : null,
    };
  }

  /** GET /v1/privacy-requests/{id}. */
  async get(principal: Principal, id: string): Promise<PrivacyRequestDetail> {
    const organizationId = this.organizationOf(principal);
    await this.requireHandler(principal, organizationId, id);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id);
      if (!row) throw errors.protectedNotFound('privacy_request');
      return this.detail(trx, principal, row);
    });
  }

  /**
   * POST /v1/privacy-requests: somebody asked at the desk, by phone or by email. Whoever writes it
   * down is not told what has to be settled first: an open access review or a debt is for the
   * person who handles it (§4.10).
   */
  async record(
    principal: Principal,
    input: RecordPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequestSummary> {
    const organizationId = this.organizationOf(principal);
    await this.authorization.require(principal, IdentityActions.recordPrivacyRequest, {
      type: 'person',
      id: input.personId,
      organizationId,
      subjectPersonIds: [input.personId],
      protected: true,
    });
    return this.uow.run(async ({ trx }) => {
      await lockPersonsForShare(trx, organizationId, [input.personId]);
      const person = await trx
        .selectFrom('persons')
        .select(['id', 'kind', 'status', 'erased_at'])
        .where('organization_id', '=', organizationId)
        .where('id', '=', input.personId)
        .executeTakeFirst();
      if (!person || person.erased_at !== null) throw errors.protectedNotFound('person');
      if (person.status === 'merged') {
        throw errors.invalidTransition('Person', person.status, 'ask_privacy_request');
      }
      if (person.kind !== 'adult') {
        throw errors.validation(
          "Open the parent's or guardian's record and write the request down there, about this child.",
          { code: 'ASKED_BY_AN_ADULT' },
        );
      }
      const account = await trx
        .selectFrom('accounts')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', input.personId)
        .where('status', '=', 'active')
        .executeTakeFirst();
      const row = await this.create(
        trx,
        principal,
        {
          organizationId,
          accountId: account?.id ?? null,
          personId: input.personId,
          kind: input.kind,
          childPersonId: input.childPersonId,
          note: input.note ?? null,
          source: 'staff',
          reason: input.reason,
        },
        correlationId,
      );
      const names = await displayNamesOf(trx, organizationId, [input.personId]);
      return this.summary(row, await this.view(trx, row), names);
    });
  }

  /** POST /v1/privacy-requests/{id}/start: the review; a deletion then goes to the administrator. */
  async start(
    principal: Principal,
    id: string,
    input: StartPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    const organizationId = this.organizationOf(principal);
    await this.requireHandler(principal, organizationId, id);
    return this.uow.run(async ({ trx }) => {
      const row = await this.lockOrRefuse(trx, organizationId, id);
      assertExpectedRevision(input.expectedRevision, row.revision);
      const moved = await this.move(trx, principal, row, 'start', {
        action: IdentityActions.handlePrivacyRequest.id,
        reason: input.reason ?? null,
        correlationId,
      });
      if (moved.kind === 'delete') {
        await this.exceptions.raise(trx, {
          organizationId,
          category: PRIVACY_ERASURE_CATEGORY,
          severity: 'warning',
          title: 'A deletion was reviewed and can be carried out',
          affectedType: 'privacy_request',
          affectedId: moved.id,
          ownerQueue: 'system_administrator',
          deadlineAt: new Date(moved.due_at),
          dedupeKey: `${PRIVACY_ERASURE_CATEGORY}:${moved.id}`,
        });
      }
      return this.detail(trx, principal, moved);
    });
  }

  /** POST /v1/privacy-requests/{id}/decline. */
  async decline(
    principal: Principal,
    id: string,
    input: AnswerPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    return this.answer(principal, id, 'decline', input, correlationId);
  }

  /** POST /v1/privacy-requests/{id}/complete: only for a copy; a deletion ends by being carried out. */
  async complete(
    principal: Principal,
    id: string,
    input: AnswerPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    return this.answer(principal, id, 'complete', input, correlationId);
  }

  private async answer(
    principal: Principal,
    id: string,
    event: 'decline' | 'complete',
    input: AnswerPrivacyRequestInput,
    correlationId: string | null,
  ): Promise<PrivacyRequestDetail> {
    const organizationId = this.organizationOf(principal);
    await this.requireHandler(principal, organizationId, id);
    return this.uow.run(async ({ trx }) => {
      const row = await this.lockOrRefuse(trx, organizationId, id);
      assertExpectedRevision(input.expectedRevision, row.revision);
      if (event === 'complete' && row.kind === 'delete') {
        throw errors.resourceConflict('A deletion ends when it is carried out.', {
          code: 'DELETION_NOT_CARRIED_OUT',
        });
      }
      const closed = await this.move(trx, principal, row, event, {
        action: IdentityActions.handlePrivacyRequest.id,
        reason: input.reason ?? null,
        answer: input.answer,
        correlationId,
      });
      // A deletion sends its own email when it is carried out.
      if (row.requested_by_person_id) {
        const email = await this.emailOf(trx, organizationId, row.requested_by_person_id);
        const { organizationName } = await this.codeMails.namesFor(trx, organizationId, null);
        if (email) {
          await this.codeMails.queuePrivacyAnswer(
            trx,
            principal,
            {
              organizationId,
              requestId: row.id,
              recipientEmail: email,
              ...privacyRequestFinishedText({
                organizationName,
                outcome: { kind: event === 'complete' ? 'copied' : 'declined' },
                answer: input.answer,
              }),
            },
            correlationId,
          );
        }
      }
      return this.detail(trx, principal, closed);
    });
  }

  /** GET /v1/privacy-requests/{id}/data: the copy, while the request is being handled (audited). */
  async copy(
    principal: Principal,
    id: string,
    correlationId: string | null,
  ): Promise<PersonalDataCopy> {
    const organizationId = this.organizationOf(principal);
    await this.requireHandler(principal, organizationId, id);
    return this.uow.run(async ({ trx }) => {
      const row = await this.load(trx, organizationId, id);
      if (!row) throw errors.protectedNotFound('privacy_request');
      if (row.kind !== 'export' || row.status !== 'in_progress') {
        throw errors.resourceConflict('Take the request on first; the copy is made for it.', {
          code: 'PRIVACY_REQUEST_NOT_IN_PROGRESS',
        });
      }
      const leftOut = await this.leftOutOf(trx, row);
      const scope = await this.scopeOf(trx, principal, row, leftOut);
      const view = await this.view(trx, row);
      const people = view.people.filter((p) => !leftOut.includes(p.personId));
      const names = new Map<string, string>();
      for (const { personId, name } of people.length > 1 ? people : []) {
        const same = await this.people.personIdsResolvingTo(organizationId, personId, trx);
        for (const id of same) names.set(id, name);
      }
      const sections = await this.personalData.copy(trx, scope, names);
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.handlePrivacyRequest.id,
        targetType: 'privacy_request',
        targetId: row.id,
        correlationId,
        details: {
          operation: 'copy',
          personIds: scope.personIds,
          ...(leftOut.length > 0 ? { leftOutPersonIds: leftOut } : {}),
          rows: Object.fromEntries(sections.map((s) => [s.title, s.rows.length])),
        },
      });
      return {
        requestId: row.id,
        producedAt: iso(this.clock.now()),
        people,
        sections,
      };
    });
  }

  // -------------------------------------------------------------------------------------------
  // Shared with the erasure command
  // -------------------------------------------------------------------------------------------

  async lockOrRefuse(trx: Trx, organizationId: string, id: string): Promise<PrivacyRequestRow> {
    const row = await this.lock(trx, organizationId, id);
    if (!row) throw errors.protectedNotFound('privacy_request');
    return row;
  }

  /**
   * SPK-IAM-003, SPK-IAM-005: the children in a request for a copy whom the person who asked may not
   * see now, because a review paused their access or it has ended since. Their data is not handed out.
   */
  private async leftOutOf(trx: Trx, row: PrivacyRequestRow): Promise<string[]> {
    const asker = row.requested_by_person_id;
    if (row.kind !== 'export' || !asker) return [];
    const organizationId = row.organization_id;
    const actor = await this.people.resolveCanonicalPersonId(organizationId, asker, trx);
    const left: string[] = [];
    for (const id of (await this.subjectsOf(trx, organizationId, [row.id])).get(row.id) ?? []) {
      const subject = await this.people.resolveCanonicalPersonId(organizationId, id, trx);
      if (subject === actor) continue;
      const seen = await this.authority.hasPermission(organizationId, actor, subject, 'view', trx);
      if (!seen) left.push(id);
    }
    return left;
  }

  /** The children this person looks after and may see: nothing is said about one they may not. */
  private async childrenSeenBy(
    organizationId: string,
    personId: string,
    now: Date,
    trx?: Trx,
  ): Promise<string[]> {
    const seen: string[] = [];
    for (const id of await childrenOf(trx ?? this.db, organizationId, personId, now)) {
      if (await this.authority.hasPermission(organizationId, personId, id, 'view', trx)) {
        seen.push(id);
      }
    }
    return seen;
  }

  /** Every record that is one of the people asked about, and their sign-ins. */
  async scopeOf(
    trx: Trx,
    principal: Principal,
    row: PrivacyRequestRow,
    without: readonly string[] = [],
  ): Promise<PrivacyScope> {
    const organizationId = row.organization_id;
    const subjects = await this.subjectsOf(trx, organizationId, [row.id]);
    const personIds = new Set<string>();
    for (const personId of subjects.get(row.id) ?? []) {
      if (without.includes(personId)) continue;
      for (const id of await this.people.personIdsResolvingTo(organizationId, personId, trx)) {
        personIds.add(id);
      }
    }
    const accounts =
      personIds.size > 0
        ? await trx
            .selectFrom('accounts')
            .select('id')
            .where('organization_id', '=', organizationId)
            .where('person_id', 'in', [...personIds])
            .orderBy('id')
            .execute()
        : [];
    const accountIds = new Set(accounts.map((a) => a.id));
    // The sign-in that asked belongs to it, with or without a record behind it; not a parent's own
    // sign-in when the request is about one child.
    if (row.scope === 'account' && row.requested_by_account_id) {
      accountIds.add(row.requested_by_account_id);
    }
    return {
      organizationId,
      askedBy: row.requested_by_person_id
        ? await this.people.personIdsResolvingTo(organizationId, row.requested_by_person_id, trx)
        : [],
      personIds: [...personIds].sort(),
      accountIds: [...accountIds].sort(),
      at: this.clock.now(),
      actor: principal,
    };
  }

  /** What has to be settled before these people can be erased: identity's own and every module's. */
  async blockers(trx: Trx, row: PrivacyRequestRow, scope: PrivacyScope): Promise<PrivacyBlocker[]> {
    if (scope.personIds.length === 0) return [];
    const { organizationId, at } = scope;
    const people = [...scope.personIds];
    const reviews = await trx
      .selectFrom('access_reviews')
      .select('subject_person_id')
      .distinct()
      .where('organization_id', '=', organizationId)
      .where('subject_person_id', 'in', people)
      .where('status', '<>', 'closed')
      .execute();
    const staff = await trx
      .selectFrom('staff_memberships')
      .select('person_id')
      .distinct()
      .where('organization_id', '=', organizationId)
      .where('person_id', 'in', people)
      .where('status', '=', 'active')
      .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', at)]))
      .execute();
    const found: PrivacyBlocker[] = [
      ...reviews.map((r) => ({
        code: 'ACCESS_REVIEW_OPEN',
        text: 'An access review is open. Close it first.',
        personId: r.subject_person_id,
      })),
      ...staff.map((r) => ({
        code: 'WORKS_HERE',
        text: 'Has a staff role. End the staff role first.',
        personId: r.person_id,
      })),
    ];
    const requester = row.requested_by_person_id;
    const subjects = await trx
      .selectFrom('persons')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', 'in', people)
      .where('kind', '=', 'child')
      .where('status', '=', 'active')
      .execute();
    const guardians = await guardiansOf(
      trx,
      organizationId,
      subjects.map((s) => s.id),
      at,
    );
    for (const [childId, who] of guardians) {
      if (who.some((id) => id !== requester && !people.includes(id))) {
        found.push({
          code: 'ANOTHER_GUARDIAN',
          text: 'Another parent or guardian also looks after this child. Decline this request, or settle it with both of them.',
          personId: childId,
        });
      }
    }
    // A child added since the request was made would be left without any adult.
    for (const adultId of people) {
      const left = (await childrenOf(trx, organizationId, adultId, at)).filter(
        (id) => !people.includes(id),
      );
      const who = await guardiansOf(trx, organizationId, left, at);
      for (const childId of left) {
        if (who.get(childId)?.every((id) => people.includes(id))) {
          found.push({
            code: 'CHILD_LEFT_ALONE',
            text: 'This child would be left without a parent or guardian. Ask for a new request that covers the child.',
            personId: childId,
          });
        }
      }
    }
    // Another family's child may have one of them on its emergency list. That number is for the
    // child's safety: the family names somebody else first, instead of finding the list empty.
    const listed = await trx
      .selectFrom('person_emergency_contacts as e')
      .innerJoin('contact_points as c', (join) =>
        join
          .onRef('c.organization_id', '=', 'e.organization_id')
          .on('c.kind', '=', 'phone')
          .on('c.person_id', 'in', people)
          .on(sql<boolean>`right(regexp_replace(c.value, '[^0-9]', '', 'g'), 10)
            = right(regexp_replace(e.phone, '[^0-9]', '', 'g'), 10)`),
      )
      .select('e.person_id')
      .distinct()
      .where('e.organization_id', '=', organizationId)
      .where('e.person_id', 'not in', people)
      .execute();
    for (const { person_id } of listed) {
      found.push({
        code: 'EMERGENCY_CONTACT',
        text: "Is an emergency contact on this child's record. Ask that family who to phone instead, and change the list first.",
        personId: person_id,
      });
    }
    return [...found, ...(await this.personalData.blockers(trx, scope))];
  }

  /** Moves the request, records who and why, and settles or keeps the cards on Today. */
  async move(
    trx: Trx,
    principal: Principal,
    row: PrivacyRequestRow,
    event: PrivacyRequestEvent,
    options: {
      action: string;
      reason: string | null;
      correlationId: string | null;
      answer?: string;
      keep?: { payments_kept_until: string; forms_kept_until: string };
      details?: Record<string, unknown>;
    },
  ): Promise<PrivacyRequestRow> {
    const now = this.clock.now();
    const status = PrivacyRequestMachine.next(row.status, event);
    const closes = PrivacyRequestMachine.isTerminal(status);
    const by = json(snapshotActor(principal));
    const updated = await trx
      .updateTable('privacy_requests')
      .set({
        status,
        ...(event === 'start' ? { started_at: now, started_by: by } : {}),
        ...(closes ? { closed_at: now, closed_by: by } : {}),
        ...(options.answer !== undefined ? { answer: options.answer } : {}),
        ...(options.keep ?? {}),
        revision: row.revision + 1,
      })
      .where('organization_id', '=', row.organization_id)
      .where('id', '=', row.id)
      .where('revision', '=', row.revision)
      .executeTakeFirst();
    ensureUpdated(updated.numUpdatedRows, () =>
      errors.staleRevision(row.revision, row.revision + 1),
    );
    await this.audit.record(trx, {
      organizationId: row.organization_id,
      actor: principal,
      action: options.action,
      targetType: 'privacy_request',
      targetId: row.id,
      beforeRevision: row.revision,
      afterRevision: row.revision + 1,
      reason: options.reason,
      correlationId: options.correlationId,
      details: { kind: row.kind, from: row.status, to: status, ...(options.details ?? {}) },
    });
    await this.outbox.enqueue(trx, IdentityEvents.privacyRequestChanged, {
      organizationId: row.organization_id,
      aggregateType: 'privacy_request',
      aggregateId: row.id,
      payload: { requestId: row.id, kind: row.kind, status },
      correlationId: options.correlationId,
    });
    if (closes) {
      await this.settleCards(trx, row.organization_id, row.id, options.correlationId);
    }
    return (await this.load(trx, row.organization_id, row.id)) as PrivacyRequestRow;
  }

  async detail(
    trx: Trx,
    principal: Principal,
    row: PrivacyRequestRow,
  ): Promise<PrivacyRequestDetail> {
    const organizationId = row.organization_id;
    const view = await this.view(trx, row);
    const open = row.kind === 'delete' && !PrivacyRequestMachine.isTerminal(row.status);
    const blockers = open
      ? await this.blockers(trx, row, await this.scopeOf(trx, principal, row))
      : [];
    const leftOut = PrivacyRequestMachine.isTerminal(row.status)
      ? []
      : await this.leftOutOf(trx, row);
    const names = await displayNamesOf(trx, organizationId, [
      ...blockers.flatMap((b) => (b.personId ? [b.personId] : [])),
      ...(row.requested_by_person_id ? [row.requested_by_person_id] : []),
    ]);
    return {
      ...view,
      source: row.source,
      requestedBy: this.line(row, names),
      startedAt: isoOrNull(row.started_at),
      paymentsKeptUntil: row.payments_kept_until,
      formsKeptUntil: row.forms_kept_until,
      blockers: blockers.map((b) => ({
        code: b.code,
        text: b.text,
        person: b.personId ? { personId: b.personId, name: names.get(b.personId) ?? '' } : null,
      })),
      leftOut: view.people.filter((p) => leftOut.includes(p.personId)),
    };
  }

  /** The address the person reads: their primary email, a verified one first. */
  async emailOf(trx: Trx, organizationId: string, personId: string): Promise<string | null> {
    // A merge after the request moved the address to the surviving record.
    const ids = await this.people.personIdsResolvingTo(organizationId, personId, trx);
    if (ids.length === 0) return null;
    const row = await trx
      .selectFrom('contact_points')
      .select('value')
      .where('organization_id', '=', organizationId)
      .where('person_id', 'in', ids)
      .where('kind', '=', 'email')
      .orderBy(sql`verified_at is null`)
      .orderBy('is_primary', 'desc')
      .orderBy('id')
      .executeTakeFirst();
    return row?.value ?? null;
  }

  // -------------------------------------------------------------------------------------------

  private async create(
    trx: Trx,
    principal: Principal,
    input: {
      organizationId: string;
      accountId: string | null;
      personId: string | null;
      kind: 'delete' | 'export';
      childPersonId: string | undefined;
      note: string | null;
      source: 'app' | 'staff';
      reason: string | null;
    },
    correlationId: string | null,
  ): Promise<PrivacyRequestRow> {
    const { organizationId, personId } = input;
    const now = this.clock.now();
    const subjects = await this.subjectsFor(trx, input, now);
    const scope: PrivacyRequestScope = input.childPersonId ? 'child' : 'account';
    const open = await this.openOne(trx, input, scope);
    if (open) return open;
    const id = newId();
    const dueAt = new Date(now.getTime() + this.settings.PRIVACY_REQUEST_DAYS * DAY_MS);
    await trx
      .insertInto('privacy_requests')
      .values({
        id,
        organization_id: organizationId,
        kind: input.kind,
        scope,
        source: input.source,
        requested_by_account_id: input.accountId,
        requested_by_person_id: personId,
        requested_by: json(snapshotActor(principal)),
        note: input.note,
        requested_at: now,
        due_at: dueAt,
        started_at: null,
        started_by: null,
        closed_at: null,
        closed_by: null,
        answer: null,
        payments_kept_until: null,
        forms_kept_until: null,
      })
      .execute();
    if (subjects.length > 0) {
      await trx
        .insertInto('privacy_request_subjects')
        .values(
          subjects.map((person) => ({
            organization_id: organizationId,
            request_id: id,
            person_id: person,
          })),
        )
        .execute();
    }
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action:
        input.source === 'app'
          ? IdentityActions.askPrivacyRequest.id
          : IdentityActions.recordPrivacyRequest.id,
      targetType: 'privacy_request',
      targetId: id,
      afterRevision: 1,
      reason: input.reason,
      correlationId,
      details: { kind: input.kind, scope, source: input.source, personIds: subjects },
    });
    await this.outbox.enqueue(trx, IdentityEvents.privacyRequestChanged, {
      organizationId,
      aggregateType: 'privacy_request',
      aggregateId: id,
      payload: { requestId: id, kind: input.kind, status: 'received' },
      correlationId,
    });
    await this.exceptions.raise(trx, {
      organizationId,
      category: PRIVACY_REQUEST_CATEGORY,
      severity: 'warning',
      title:
        input.kind === 'delete'
          ? 'Somebody asked us to delete their data'
          : 'Somebody asked for a copy of their data',
      affectedType: 'privacy_request',
      affectedId: id,
      ownerQueue: 'general_manager',
      deadlineAt: dueAt,
      dedupeKey: `${PRIVACY_REQUEST_CATEGORY}:${id}`,
    });
    return (await this.load(trx, organizationId, id)) as PrivacyRequestRow;
  }

  /**
   * Who a request covers. One child: the person asking must be a parent or guardian of the child
   * and may see the child now, and for a deletion they must be the only one. The whole account: the
   * person, and the children only they look after (a copy covers every child they look after).
   */
  private async subjectsFor(
    trx: Trx,
    input: {
      organizationId: string;
      personId: string | null;
      kind: 'delete' | 'export';
      childPersonId: string | undefined;
    },
    now: Date,
  ): Promise<string[]> {
    const { organizationId, personId, kind, childPersonId } = input;
    if (childPersonId) {
      const guardians = await guardiansOf(trx, organizationId, [childPersonId], now);
      const who = guardians.get(childPersonId) ?? [];
      if (
        !personId ||
        !who.includes(personId) ||
        !(await this.authority.hasPermission(organizationId, personId, childPersonId, 'view', trx))
      ) {
        throw errors.protectedNotFound('person');
      }
      if (kind === 'delete' && who.length > 1) {
        throw errors.resourceConflict(
          'Another parent or guardian also looks after this child. The front desk settles this with both of you.',
          { code: 'ANOTHER_GUARDIAN' },
        );
      }
      return [childPersonId];
    }
    if (!personId) return [];
    const children = await this.childrenSeenBy(organizationId, personId, now, trx);
    if (kind === 'export') return [personId, ...children];
    const guardians = await guardiansOf(trx, organizationId, children, now);
    return [personId, ...children.filter((id) => guardians.get(id)?.length === 1)];
  }

  /** The open request of the same kind, if there is one: a second tap makes no second request. */
  private async openOne(
    trx: Trx,
    input: {
      organizationId: string;
      accountId: string | null;
      personId: string | null;
      kind: 'delete' | 'export';
      childPersonId: string | undefined;
    },
    scope: PrivacyRequestScope,
  ): Promise<PrivacyRequestRow | null> {
    // Serializes two requests of one person, so the second one finds the first.
    await sql`select pg_advisory_xact_lock(hashtextextended(${`privacy_request:${input.organizationId}:${input.personId ?? input.accountId}`}, 0))`.execute(
      trx,
    );
    let query = trx
      .selectFrom('privacy_requests')
      .selectAll()
      .where('organization_id', '=', input.organizationId)
      .where('kind', '=', input.kind)
      .where('scope', '=', scope)
      .where('status', 'in', [...OPEN_STATES]);
    query = input.personId
      ? query.where('requested_by_person_id', '=', input.personId)
      : query.where('requested_by_account_id', '=', input.accountId);
    if (input.childPersonId) {
      const childId = input.childPersonId;
      query = query.where('id', 'in', (eb) =>
        eb
          .selectFrom('privacy_request_subjects')
          .select('request_id')
          .where('organization_id', '=', input.organizationId)
          .where('person_id', '=', childId),
      );
    }
    return (await query.executeTakeFirst()) ?? null;
  }

  private async settleCards(
    trx: Trx,
    organizationId: string,
    requestId: string,
    correlationId: string | null,
  ): Promise<void> {
    await resolveTodayItems(trx, this.exceptions, {
      organizationId,
      actor: 'identity.privacy_requests',
      dedupeKeys: [
        `${PRIVACY_REQUEST_CATEGORY}:${requestId}`,
        `${PRIVACY_ERASURE_CATEGORY}:${requestId}`,
      ],
      reason: 'The request is finished.',
      resolution: { privacyRequestId: requestId },
      correlationId,
    });
  }

  private async subjectsOf(
    db: Db | Trx,
    organizationId: string,
    requestIds: readonly string[],
  ): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    if (requestIds.length === 0) return found;
    const rows = await db
      .selectFrom('privacy_request_subjects')
      .select(['request_id', 'person_id'])
      .where('organization_id', '=', organizationId)
      .where('request_id', 'in', [...requestIds])
      .orderBy('person_id')
      .execute();
    for (const row of rows) {
      found.set(row.request_id, [...(found.get(row.request_id) ?? []), row.person_id]);
    }
    return found;
  }

  private async views(
    db: Db | Trx,
    organizationId: string,
    rows: readonly PrivacyRequestRow[],
  ): Promise<PrivacyRequest[]> {
    const subjects = await this.subjectsOf(
      db,
      organizationId,
      rows.map((r) => r.id),
    );
    const names = await displayNamesOf(db, organizationId, [...subjects.values()].flat());
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      scope: row.scope,
      status: row.status,
      // Whoever asked first, then the children.
      people: [...(subjects.get(row.id) ?? [])]
        .sort(
          (a, b) =>
            Number(b === row.requested_by_person_id) - Number(a === row.requested_by_person_id),
        )
        .map((personId) => ({ personId, name: names.get(personId) ?? '' })),
      note: row.note,
      requestedAt: iso(row.requested_at),
      dueAt: iso(row.due_at),
      closedAt: isoOrNull(row.closed_at),
      answer: row.answer,
      revision: row.revision,
    }));
  }

  private async view(db: Db | Trx, row: PrivacyRequestRow): Promise<PrivacyRequest> {
    return (await this.views(db, row.organization_id, [row]))[0] as PrivacyRequest;
  }

  private summary(
    row: PrivacyRequestRow,
    request: PrivacyRequest,
    names: ReadonlyMap<string, string>,
  ): PrivacyRequestSummary {
    const { note: _note, answer: _answer, ...view } = request;
    return { ...view, source: row.source, requestedBy: this.line(row, names) };
  }

  private line(row: PrivacyRequestRow, names: ReadonlyMap<string, string>) {
    return row.requested_by_person_id
      ? {
          personId: row.requested_by_person_id,
          name: names.get(row.requested_by_person_id) ?? '',
        }
      : null;
  }

  /** `date` columns are read as text, so both database drivers answer `YYYY-MM-DD`. */
  private async load(
    db: Db | Trx,
    organizationId: string,
    id: string,
  ): Promise<PrivacyRequestRow | null> {
    const row = await db
      .selectFrom('privacy_requests')
      .selectAll()
      .select([
        sql<string | null>`payments_kept_until::text`.as('payments_kept_until'),
        sql<string | null>`forms_kept_until::text`.as('forms_kept_until'),
      ])
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    return (row as PrivacyRequestRow | undefined) ?? null;
  }

  private async lock(
    trx: Trx,
    organizationId: string,
    id: string,
  ): Promise<PrivacyRequestRow | null> {
    const locked = await trx
      .selectFrom('privacy_requests')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    return locked ? this.load(trx, organizationId, id) : null;
  }

  private async requireHandler(
    principal: Principal,
    organizationId: string,
    id: string,
  ): Promise<void> {
    await this.authorization.require(principal, IdentityActions.handlePrivacyRequest, {
      type: 'privacy_request',
      id,
      organizationId,
      protected: true,
    });
  }

  private accountOf(principal: Principal): { organizationId: string; accountId: string } {
    const { organizationId, accountId } = principal;
    if (!organizationId || !accountId || principal.kind === 'system') {
      throw errors.authenticationRequired();
    }
    return { organizationId, accountId };
  }

  private organizationOf(principal: Principal): string {
    if (!principal.organizationId) throw errors.authenticationRequired();
    return principal.organizationId;
  }
}
