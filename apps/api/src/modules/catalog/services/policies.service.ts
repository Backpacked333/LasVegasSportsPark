import { Inject, Injectable } from '@nestjs/common';
import {
  decodeCursor,
  encodeCursor,
  errors,
  newId,
  POLICY_CONTENT_SCHEMAS,
  staffFacilityScope,
  z,
  type Approval,
  type ApprovePolicyVersionInput,
  type CreatePolicyVersionInput,
  type ListPolicyVersionsQuery,
  type Page,
  type PolicyKind,
  type PolicyVersion,
  type Principal,
  type RetirePolicyVersionInput,
  type WaiverStatus,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  CapabilityService,
  CLOCK,
  DATABASE,
  Outbox,
  snapshotActor,
  UnitOfWork,
  executorFor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { PERSON_DIRECTORY_PORT, personRecordIds, type PersonDirectoryPort } from '../../identity';
import { CatalogActions } from '../catalog.actions';
import { CatalogEvents } from '../catalog.events';
import { POLICY_APPROVAL_ACTION } from '../catalog.policy';
import type { PolicyPort, WaiverFinding, WaiverFindingsRequest } from '../catalog.ports';
import { assertCatalogReferences } from './entitlement-definitions.service';
import { organizationOf, toApproval, toPolicyVersion } from '../catalog.shared';
import { PolicyVersionMachine } from '../catalog.state-machines';
import { WaiverStatusReader } from './waiver-status.reader';

const Cursor = z.object({ kind: z.string(), key: z.string(), version: z.number(), id: z.string() });

/**
 * CAT-02: content rules per policy kind (`POLICY_CONTENT_SCHEMAS`). Booking terms and taxes or
 * fees must state every value (none is assumed, DEC-057, POL-040); eligibility and cancellation
 * content is checked only for its Package G keys. Returns the parsed content.
 */
export function parsePolicyContent(
  kind: PolicyKind,
  content: Record<string, unknown>,
): Record<string, unknown> {
  const schema = (POLICY_CONTENT_SCHEMAS as Partial<Record<PolicyKind, z.ZodType>>)[kind];
  if (!schema) return content;
  const result = schema.safeParse(content);
  if (!result.success) {
    throw errors.validation(
      `The content of a ${kind} policy version is incomplete or invalid.`,
      result.error.issues.map((i) => ({
        path: ['content', ...i.path.map(String)].join('.'),
        message: i.message,
        code: i.code,
      })),
    );
  }
  return result.data as Record<string, unknown>;
}

/**
 * Versioned policies (§4.4 PolicyVersion/Approval, SPK-REG-002, SPK-PAY-003). A version is drafted
 * by any policy author, approved by the role that owns its kind (catalog.policy.ts) and covers the
 * whole organization, and retired explicitly: approving a newer version retires nothing automatically, so two approved versions
 * may coexist with different effective windows. Approved content is immutable (migration 0200).
 */
@Injectable()
export class PoliciesService implements PolicyPort {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly capabilities: CapabilityService,
    private readonly waivers: WaiverStatusReader,
    @Inject(PERSON_DIRECTORY_PORT) private readonly persons: PersonDirectoryPort,
  ) {}

  async createPolicyVersion(
    principal: Principal,
    body: CreatePolicyVersionInput,
    correlationId: string | null,
  ): Promise<PolicyVersion> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.createPolicyVersion, {
      type: 'policy_version',
      organizationId,
    });
    const content = parsePolicyContent(body.kind, body.content);
    return this.uow.run(async ({ trx }) => {
      // SPK-REG-011 (proposed, DEC-095): a waiver family exists only where the organization has
      // turned liability waivers on. Approving and retiring a version are never gated.
      if (body.kind === 'waiver') {
        await this.capabilities.require(organizationId, 'liability_waivers', trx);
      }
      // §4.3: an eligibility rule requiring membership names offerings or programs that exist.
      if (body.kind === 'eligibility') {
        await assertCatalogReferences(
          trx,
          organizationId,
          content['membershipRequired'] as { offeringIds?: string[]; programIds?: string[] },
          'content.membershipRequired',
        );
      }
      const latest = await trx
        .selectFrom('policy_versions')
        .select((eb) => eb.fn.max('version').as('version'))
        .where('organization_id', '=', organizationId)
        .where('kind', '=', body.kind)
        .where('key', '=', body.key)
        .executeTakeFirst();
      const version = (latest?.version ?? 0) + 1;
      const id = newId();
      let row;
      try {
        row = await trx
          .insertInto('policy_versions')
          .values({
            id,
            organization_id: organizationId,
            kind: body.kind,
            key: body.key,
            version,
            title: body.title,
            content: json(content),
            effective_from: new Date(body.effectiveFrom),
            effective_to: body.effectiveTo ? new Date(body.effectiveTo) : null,
            approved_by: null,
            approved_at: null,
            retired_at: null,
            retired_reason: null,
            created_by: json(snapshotActor(principal)),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.resourceConflict('Another version of this policy was created concurrently.');
        }
        throw error;
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'catalog.policy_version_created',
        targetType: 'policy_version',
        targetId: id,
        afterRevision: row.revision,
        reason: body.reason ?? null,
        correlationId,
        details: { kind: body.kind, key: body.key, version },
      });
      await this.outbox.enqueue(trx, CatalogEvents.policyVersionCreated, {
        organizationId,
        aggregateType: 'policy_version',
        aggregateId: id,
        payload: { policyVersionId: id, kind: body.kind, key: body.key, version },
        correlationId,
      });
      return toPolicyVersion(row);
    });
  }

  /** Approval by the role that owns the kind; records an approval fact (§4.4 Approval). */
  async approve(
    principal: Principal,
    id: string,
    body: ApprovePolicyVersionInput,
    correlationId: string | null,
  ): Promise<PolicyVersion> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const current = await this.loadForUpdate(trx, organizationId, id);
      await this.requireApprover(principal, organizationId, current);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const next = PolicyVersionMachine.next(current.approval_status, 'approve');
      const now = this.clock.now();
      const updated = await trx
        .updateTable('policy_versions')
        .set({
          approval_status: next,
          approved_by: json(snapshotActor(principal)),
          approved_at: now,
          revision: current.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', current.revision)
        .returningAll()
        .executeTakeFirstOrThrow();
      const approvalId = await this.recordApproval(trx, principal, organizationId, {
        subjectType: 'policy_version',
        subjectId: id,
        reason: body.reason ?? null,
        details: { kind: current.kind, key: current.key, version: current.version },
      });
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'catalog.policy_version_approved',
        targetType: 'policy_version',
        targetId: id,
        beforeRevision: current.revision,
        afterRevision: updated.revision,
        reason: body.reason ?? null,
        correlationId,
        details: { approvalId },
      });
      await this.outbox.enqueue(trx, CatalogEvents.policyVersionApproved, {
        organizationId,
        aggregateType: 'policy_version',
        aggregateId: id,
        payload: {
          policyVersionId: id,
          approvalId,
          kind: current.kind,
          key: current.key,
          version: current.version,
          effectiveFrom: new Date(updated.effective_from).toISOString(),
          effectiveTo: updated.effective_to ? new Date(updated.effective_to).toISOString() : null,
        },
        correlationId,
      });
      return toPolicyVersion(updated);
    });
  }

  async retire(
    principal: Principal,
    id: string,
    body: RetirePolicyVersionInput,
    correlationId: string | null,
  ): Promise<PolicyVersion> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      const current = await this.loadForUpdate(trx, organizationId, id);
      await this.requireApprover(principal, organizationId, current);
      assertExpectedRevision(body.expectedRevision, current.revision);
      const next = PolicyVersionMachine.next(current.approval_status, 'retire');
      const now = this.clock.now();
      let effectiveTo: Date | undefined;
      if (body.effectiveTo) {
        effectiveTo = new Date(body.effectiveTo);
        if (effectiveTo.getTime() <= new Date(current.effective_from).getTime()) {
          throw errors.validation('effectiveTo must be after effectiveFrom.', {
            path: 'effectiveTo',
          });
        }
        // SPK-PAY-002, §4.4: retirement only shortens the approved window from now on. A past
        // effectiveTo would exclude instants at which records already cited this version; a later
        // one would extend what was approved.
        if (effectiveTo.getTime() < now.getTime()) {
          throw errors.validation('effectiveTo must not be in the past.', { path: 'effectiveTo' });
        }
        if (
          current.effective_to !== null &&
          effectiveTo.getTime() > new Date(current.effective_to).getTime()
        ) {
          throw errors.validation(
            'effectiveTo must not extend the approved effective window; approve a new version instead.',
            { path: 'effectiveTo' },
          );
        }
      }
      const updated = await trx
        .updateTable('policy_versions')
        .set({
          approval_status: next,
          retired_at: now,
          retired_reason: body.reason,
          effective_to: effectiveTo,
          revision: current.revision + 1,
        })
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .where('revision', '=', current.revision)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'catalog.policy_version_retired',
        targetType: 'policy_version',
        targetId: id,
        beforeRevision: current.revision,
        afterRevision: updated.revision,
        reason: body.reason,
        correlationId,
      });
      await this.outbox.enqueue(trx, CatalogEvents.policyVersionRetired, {
        organizationId,
        aggregateType: 'policy_version',
        aggregateId: id,
        payload: {
          policyVersionId: id,
          kind: current.kind,
          key: current.key,
          version: current.version,
          reason: body.reason,
        },
        correlationId,
      });
      return toPolicyVersion(updated);
    });
  }

  /**
   * Approved versions are readable by every authenticated principal of the organization (a
   * customer must read the wording they acknowledge); drafts are staff-only.
   */
  async get(principal: Principal, id: string): Promise<PolicyVersion> {
    const organizationId = organizationOf(principal);
    const row = await this.db
      .selectFrom('policy_versions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.notFound('policy version', id);
    if (row.approval_status === 'draft') {
      await this.authorization.require(principal, CatalogActions.readCatalog, {
        type: 'policy_version',
        id,
        organizationId,
      });
    }
    return toPolicyVersion(row);
  }

  async list(principal: Principal, query: ListPolicyVersionsQuery): Promise<Page<PolicyVersion>> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.readCatalog, {
      type: 'policy_version',
      organizationId,
    });
    const cursor = decodeCursor(query.cursor, Cursor);
    let q = executorFor(this.db)
      .selectFrom('policy_versions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .orderBy('kind')
      .orderBy('key')
      .orderBy('version')
      .orderBy('id')
      .limit(query.limit + 1);
    if (query.kind) q = q.where('kind', '=', query.kind);
    if (query.key) q = q.where('key', '=', query.key);
    if (query.approvalStatus) q = q.where('approval_status', '=', query.approvalStatus);
    if (cursor) {
      q = q.where(
        sql<boolean>`(kind, key, version, id) > (${cursor.kind}, ${cursor.key}, ${cursor.version}, ${cursor.id}::uuid)`,
      );
    }
    const rows = await q.execute();
    const items = rows.slice(0, query.limit).map(toPolicyVersion);
    const last = rows.length > query.limit ? rows[query.limit - 1] : undefined;
    return {
      items,
      nextCursor: last
        ? encodeCursor({ kind: last.kind, key: last.key, version: last.version, id: last.id })
        : null,
    };
  }

  async listApprovals(principal: Principal, id: string): Promise<Approval[]> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.readCatalog, {
      type: 'policy_version',
      id,
      organizationId,
    });
    const rows = await this.db
      .selectFrom('approvals')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('subject_type', '=', 'policy_version')
      .where('subject_id', '=', id)
      .orderBy('occurred_at')
      .orderBy('id')
      .execute();
    return rows.map(toApproval);
  }

  // -------------------------------------------------------------------------------------------
  // PolicyPort
  // -------------------------------------------------------------------------------------------

  async getPolicyVersion(
    organizationId: string,
    policyVersionId: string,
    trx?: Trx,
  ): Promise<PolicyVersion | null> {
    const row = await (trx ?? executorFor(this.db))
      .selectFrom('policy_versions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', policyVersionId)
      .executeTakeFirst();
    return row ? toPolicyVersion(row) : null;
  }

  async currentPolicyVersion(
    organizationId: string,
    kind: PolicyKind,
    key: string,
    at: Date,
    trx?: Trx,
  ): Promise<PolicyVersion | null> {
    const row = await (trx ?? executorFor(this.db))
      .selectFrom('policy_versions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('kind', '=', kind)
      .where('key', '=', key)
      .where('approval_status', '=', 'approved')
      .where('effective_from', '<=', at)
      .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', at)]))
      .orderBy('version', 'desc')
      .executeTakeFirst();
    return row ? toPolicyVersion(row) : null;
  }

  /**
   * CAT-02: for each key, the id of the approved version of the family effective at the instant
   * (highest version wins), read through the caller's executor; absent keys have none.
   */
  async currentVersionIdsByKey(
    db: Db | Trx,
    organizationId: string,
    kind: PolicyKind,
    keys: readonly string[],
    at: Date,
  ): Promise<Map<string, string>> {
    const unique = [...new Set(keys)];
    const out = new Map<string, string>();
    if (unique.length === 0) return out;
    const rows = await db
      .selectFrom('policy_versions')
      .select(['id', 'key', 'version'])
      .where('organization_id', '=', organizationId)
      .where('kind', '=', kind)
      .where('key', 'in', unique)
      .where('approval_status', '=', 'approved')
      .where('effective_from', '<=', at)
      .where((eb) => eb.or([eb('effective_to', 'is', null), eb('effective_to', '>', at)]))
      .orderBy('key')
      .orderBy('version', 'desc')
      .execute();
    for (const row of rows) if (!out.has(row.key)) out.set(row.key, row.id);
    return out;
  }

  async hasAcknowledgment(
    organizationId: string,
    subjectPersonId: string,
    policyVersionId: string,
    trx?: Trx,
  ): Promise<boolean> {
    const signed = await this.acknowledgedSubjects(
      organizationId,
      [subjectPersonId],
      policyVersionId,
      trx,
    );
    return signed.has(subjectPersonId);
  }

  async acknowledgedSubjects(
    organizationId: string,
    subjectPersonIds: readonly string[],
    policyVersionId: string,
    trx?: Trx,
  ): Promise<Set<string>> {
    if (subjectPersonIds.length === 0) return new Set();
    // SPK-IAM-007: a form signed under a record merged since still counts, as a waiver does
    // (`WaiverStatusReader.acceptances`); the answer names the ids asked about.
    const recordsOf = await personRecordIds(this.persons, organizationId, subjectPersonIds, trx);
    const rows = await (trx ?? executorFor(this.db))
      .selectFrom('acknowledgments')
      .select('subject_person_id')
      .distinct()
      .where('organization_id', '=', organizationId)
      .where('subject_person_id', 'in', [...new Set(subjectPersonIds.flatMap(recordsOf))])
      .where('policy_version_id', '=', policyVersionId)
      .where('status', '=', 'active')
      .execute();
    const signed = new Set(rows.map((r) => r.subject_person_id));
    return new Set(subjectPersonIds.filter((id) => recordsOf(id).some((own) => signed.has(own))));
  }

  waiverStatus(
    organizationId: string,
    personId: string,
    policyKey: string,
    at: Date,
    trx?: Trx,
  ): Promise<WaiverStatus> {
    return this.waivers.status(organizationId, personId, policyKey, at, trx);
  }

  waiverStatuses(
    organizationId: string,
    personIds: readonly string[],
    policyKey: string,
    at: Date,
    trx?: Trx,
  ): Promise<Map<string, WaiverStatus>> {
    return this.waivers.statuses(organizationId, personIds, policyKey, at, trx);
  }

  waiverFindings(
    organizationId: string,
    request: WaiverFindingsRequest,
    trx?: Trx,
  ): Promise<WaiverFinding[]> {
    return this.waivers.findings(organizationId, request, trx);
  }

  // -------------------------------------------------------------------------------------------
  // Shared with offerings: approval facts for any subject.
  // -------------------------------------------------------------------------------------------

  async recordApproval(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    input: {
      subjectType: 'policy_version' | 'offering_publication';
      subjectId: string;
      reason: string | null;
      details?: Record<string, unknown>;
    },
  ): Promise<string> {
    const id = newId();
    await trx
      .insertInto('approvals')
      .values({
        id,
        organization_id: organizationId,
        subject_type: input.subjectType,
        subject_id: input.subjectId,
        decision: 'approved',
        actor: json(snapshotActor(principal)),
        actor_person_id: principal.personId,
        reason: input.reason,
        details: json(input.details ?? {}),
        occurred_at: this.clock.now(),
      })
      .execute();
    return id;
  }

  /**
   * §2.1, §4.14, §6.6: approving or retiring needs the role that owns the kind, held for the whole
   * organization. A policy version applies at every facility, so a role limited to some of them
   * does not decide it, whoever holds it; the refusal names who does.
   */
  private async requireApprover(
    principal: Principal,
    organizationId: string,
    version: { id: string; kind: PolicyKind },
  ): Promise<void> {
    const action = POLICY_APPROVAL_ACTION[version.kind];
    await this.authorization.require(principal, action, {
      type: 'policy_version',
      id: version.id,
      organizationId,
    });
    if (principal.kind === 'system') return;
    if (staffFacilityScope(principal, action.staffRoles) === null) return;
    const roles = action.staffRoles.map((role) => `a ${role.replaceAll('_', ' ')}`);
    const last = roles.pop() ?? '';
    const who = roles.length > 0 ? `${roles.join(', ')} or ${last}` : last;
    throw errors.accessDenied(
      `This policy applies to every facility, and your role covers only some of them. It can be approved or retired by ${who} whose role covers the whole organization.`,
      { code: 'ORGANIZATION_WIDE_ROLE_REQUIRED', roles: action.staffRoles },
    );
  }

  private async loadForUpdate(trx: Trx, organizationId: string, id: string) {
    const row = await trx
      .selectFrom('policy_versions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw errors.notFound('policy version', id);
    return row;
  }
}
