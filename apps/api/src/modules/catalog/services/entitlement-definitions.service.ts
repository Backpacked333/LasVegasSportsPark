import { Inject, Injectable } from '@nestjs/common';
import {
  ENTITLEMENT_SCOPE_SCHEMAS,
  errors,
  newId,
  type CreateEntitlementDefinitionInput,
  type EntitlementDefinition,
  type ListEntitlementDefinitionsQuery,
  type EntitlementKind,
  type Principal,
  type UpdateEntitlementDefinitionInput,
  type z,
} from '@sportspark/contracts';
import { isUniqueViolation, json, type Db } from '@sportspark/db';
import {
  assertExpectedRevision,
  AuditWriter,
  AuthorizationService,
  DATABASE,
  executorFor,
  snapshotActor,
  UnitOfWork,
  type Trx,
} from '../../../kernel';
import { CatalogActions } from '../catalog.actions';
import { organizationOf, toEntitlementDefinition } from '../catalog.shared';

/** The requirement whose explicit effects each typed scope states (CAT-02). */
const SCOPE_REQUIREMENT: Partial<Record<EntitlementKind, string>> = {
  membership_benefit: 'SPK-COND-001',
  package_credits: 'SPK-COND-002',
  party_package: 'SPK-COND-003',
  rental_resource: 'SPK-COND-003',
};

/**
 * §4.3, SPK-COND-001/002: the offerings and programs a scope or policy names must exist in the
 * caller's organization (catalog-owned records), so a definition never points at another
 * organization's records or at nothing. Throws VALIDATION_FAILED naming the first missing path.
 */
export async function assertCatalogReferences(
  db: Db | Trx,
  organizationId: string,
  ids: { offeringIds?: readonly string[]; programIds?: readonly string[] } | undefined,
  path: string,
): Promise<void> {
  if (!ids) return;
  const check = async (
    table: 'offerings' | 'programs',
    list: readonly string[] | undefined,
    key: string,
  ) => {
    const wanted = [...new Set(list ?? [])];
    if (wanted.length === 0) return;
    const found = new Set(
      (
        await db
          .selectFrom(table)
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('id', 'in', wanted)
          .execute()
      ).map((r) => r.id),
    );
    const missing = wanted.filter((id) => !found.has(id));
    if (missing.length > 0) {
      throw errors.validation(
        `Every ${key === 'offeringIds' ? 'offering' : 'program'} named must exist in this organization.`,
        [
          {
            path: `${path}.${key}`,
            message: `unknown: ${missing.join(', ')}`,
            code: 'unknown_reference',
          },
        ],
      );
    }
  };
  await check('offerings', ids.offeringIds, 'offeringIds');
  await check('programs', ids.programIds, 'programIds');
}

/** The offering and program references a typed scope makes, with the path each lives at. */
function scopeReferences(
  kind: EntitlementKind,
  scope: Record<string, unknown>,
): Array<{ ids: { offeringIds?: string[]; programIds?: string[] }; path: string }> {
  if (kind === 'membership_benefit') {
    const attendance = scope['attendance'] as { mode: string; appliesTo?: object } | undefined;
    return attendance?.appliesTo
      ? [{ ids: attendance.appliesTo, path: 'scope.attendance.appliesTo' }]
      : [];
  }
  if (kind === 'package_credits') {
    const appliesTo = scope['appliesTo'] as object | undefined;
    return appliesTo ? [{ ids: appliesTo, path: 'scope.appliesTo' }] : [];
  }
  return [];
}

/**
 * CAT-02: a membership benefit, package credits, party package or rental resource scope must
 * satisfy its schema (every key required, no defaults; `ENTITLEMENT_SCOPE_SCHEMAS`). Other kinds
 * keep a free-form scope. Returns the parsed scope.
 */
export function parseEntitlementScope(
  kind: EntitlementKind,
  scope: Record<string, unknown>,
): Record<string, unknown> {
  const schema = (ENTITLEMENT_SCOPE_SCHEMAS as Partial<Record<EntitlementKind, z.ZodType>>)[kind];
  if (!schema) return scope;
  const result = schema.safeParse(scope);
  if (!result.success) {
    throw errors.validation(
      `The scope of a ${kind} entitlement definition must state every effect explicitly (${SCOPE_REQUIREMENT[kind]}).`,
      result.error.issues.map((i) => ({
        path: ['scope', ...i.path.map(String)].join('.'),
        message: i.message,
        code: i.code,
      })),
    );
  }
  return result.data as Record<string, unknown>;
}

/**
 * What participation a purchase grants (§4.4 EntitlementDefinition). The equivalence scope is
 * the rule enrollment uses to compute the key that forbids duplicate equivalent entitlements
 * (§4.7 invariant 2, `entitlements/equivalence-key.ts`).
 */
@Injectable()
export class EntitlementDefinitionsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
  ) {}

  async create(
    principal: Principal,
    body: CreateEntitlementDefinitionInput,
    correlationId: string | null,
  ): Promise<EntitlementDefinition> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.manageEntitlementDefinitions, {
      type: 'entitlement_definition',
      organizationId,
    });
    const scope = parseEntitlementScope(body.kind, body.scope);
    return this.uow.run(async ({ trx }) => {
      for (const ref of scopeReferences(body.kind, scope)) {
        await assertCatalogReferences(trx, organizationId, ref.ids, ref.path);
      }
      const id = newId();
      let row;
      try {
        row = await trx
          .insertInto('entitlement_definitions')
          .values({
            id,
            organization_id: organizationId,
            name: body.name,
            description: body.description ?? null,
            kind: body.kind,
            scope: json(scope),
            equivalence_scope: body.equivalenceScope,
            equivalence_rule: json(body.equivalenceRule),
            created_by: json(snapshotActor(principal)),
          })
          .returningAll()
          .executeTakeFirstOrThrow();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.validation('An entitlement definition with this name already exists.', {
            path: 'name',
          });
        }
        throw error;
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'catalog.entitlement_definition_created',
        targetType: 'entitlement_definition',
        targetId: id,
        afterRevision: row.revision,
        reason: body.reason ?? null,
        correlationId,
      });
      return toEntitlementDefinition(row);
    });
  }

  async update(
    principal: Principal,
    id: string,
    body: UpdateEntitlementDefinitionInput,
    correlationId: string | null,
  ): Promise<EntitlementDefinition> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.manageEntitlementDefinitions, {
      type: 'entitlement_definition',
      id,
      organizationId,
    });
    return this.uow.run(async ({ trx }) => {
      const current = await trx
        .selectFrom('entitlement_definitions')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!current) throw errors.notFound('entitlement definition', id);
      assertExpectedRevision(body.expectedRevision, current.revision);
      if (current.status === 'archived' && body.status !== 'active') {
        throw errors.invalidTransition('EntitlementDefinition', 'archived', 'update');
      }
      const scope =
        body.scope === undefined ? undefined : parseEntitlementScope(current.kind, body.scope);
      if (scope) {
        for (const ref of scopeReferences(current.kind, scope)) {
          await assertCatalogReferences(trx, organizationId, ref.ids, ref.path);
        }
      }
      let updated;
      try {
        updated = await trx
          .updateTable('entitlement_definitions')
          .set({
            name: body.name,
            description: body.description,
            scope: scope === undefined ? undefined : json(scope),
            equivalence_scope: body.equivalenceScope,
            equivalence_rule:
              body.equivalenceRule === undefined ? undefined : json(body.equivalenceRule),
            status: body.status,
            revision: current.revision + 1,
          })
          .where('organization_id', '=', organizationId)
          .where('id', '=', id)
          .where('revision', '=', current.revision)
          .returningAll()
          .executeTakeFirstOrThrow();
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw errors.validation('An entitlement definition with this name already exists.', {
            path: 'name',
          });
        }
        throw error;
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: 'catalog.entitlement_definition_updated',
        targetType: 'entitlement_definition',
        targetId: id,
        beforeRevision: current.revision,
        afterRevision: updated.revision,
        reason: body.reason ?? null,
        correlationId,
      });
      return toEntitlementDefinition(updated);
    });
  }

  async get(principal: Principal, id: string): Promise<EntitlementDefinition> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.readCatalog, {
      type: 'entitlement_definition',
      id,
      organizationId,
    });
    const row = await this.db
      .selectFrom('entitlement_definitions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', id)
      .executeTakeFirst();
    if (!row) throw errors.notFound('entitlement definition', id);
    return toEntitlementDefinition(row);
  }

  /** CAT-06: optionally narrowed to one kind and one status. */
  async list(
    principal: Principal,
    query: ListEntitlementDefinitionsQuery = {},
  ): Promise<EntitlementDefinition[]> {
    const organizationId = organizationOf(principal);
    await this.authorization.require(principal, CatalogActions.readCatalog, {
      type: 'entitlement_definition',
      organizationId,
    });
    let q = executorFor(this.db)
      .selectFrom('entitlement_definitions')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .orderBy('name')
      .orderBy('id');
    if (query.kind) q = q.where('kind', '=', query.kind);
    if (query.status) q = q.where('status', '=', query.status);
    const rows = await q.execute();
    return rows.map(toEntitlementDefinition);
  }
}
