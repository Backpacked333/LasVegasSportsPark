import { Injectable, type Provider } from '@nestjs/common';
import type { Principal } from '@sportspark/contracts';
import { sql } from 'kysely';
import type { Trx } from '../database/unit-of-work';
import type { ErasureTerms } from './erasure-terms';
import { KERNEL_PERSONAL_DATA } from './kernel-personal-data';

/**
 * Rows of one table that are about particular people. `about` is a condition over the table as
 * `t`, written in the owning module's code: `$1` is the people's ids (uuid[]), `$2` the ids of
 * their accounts (uuid[]).
 */
export interface PersonalRecords {
  table: string;
  about: string;
  /** Columns emptied in these rows: words about the person, or written by them. */
  erase?: readonly string[];
  /**
   * Columns that also serve other people: only the person's names and contacts are removed. Needed
   * only for rows that belong to the person without carrying their id; the others are found by it.
   */
  redact?: readonly string[];
  /**
   * For the copy of their data: what these records are called, and the columns in it. `rows`
   * replaces `about` where a record about the person also holds what somebody else wrote in
   * confidence or staff wrote for themselves: the copy holds what the person asking may read in
   * the application, nothing more (SPK-IAM-003). In it `$3` is the ids of the person asking.
   * `person` is the id of the person a record is about: a copy about several people names them.
   */
  copy?: {
    title: string;
    columns: Readonly<Record<string, string>>;
    rows?: string;
    person?: string;
  };
}

export interface PrivacyScope {
  organizationId: string;
  /** Every record of the person who asked, also when they are not one of the people below. */
  askedBy: readonly string[];
  /** Every person record that is the same person: the one asked about and those merged into it. */
  personIds: readonly string[];
  accountIds: readonly string[];
  at: Date;
  /** Who carries the command out. */
  actor: Principal;
}

/** Something that has to be settled first, in words staff can act on. Never a name. */
export interface PrivacyBlocker {
  code: string;
  text: string;
  personId: string | null;
}

/** What a module keeps about people, and how it comes out again (§4.14). */
export interface PersonalDataMap {
  module: string;
  /**
   * Free-text and JSON columns of the module's tables. When a person is erased, every row of the
   * organization is searched for their full names and contact details; a row that carries their id
   * also for a first or last name on its own.
   */
  text: Readonly<Record<string, readonly string[]>>;
  records?: readonly PersonalRecords[];
  /**
   * Tables that say something about another record and name it only by its id (`column`), like the
   * audit record of a refund. Their words are about the person when that record is.
   */
  linked?: readonly { table: string; column: string; redact: readonly string[] }[];
  /** What has to be settled before the person's data can be erased. */
  blockers?: (trx: Trx, scope: PrivacyScope) => Promise<PrivacyBlocker[]>;
  /** Ends what still works (a pass, a calendar link, a waiting message) before the text goes. */
  end?: (trx: Trx, scope: PrivacyScope) => Promise<void>;
}

export interface PersonalDataSection {
  title: string;
  rows: Record<string, unknown>[];
}

/** One statement may search a large table; the command waits for it rather than give up half-way. */
const STATEMENT_LIMIT = '5min';
/** Guards are set aside per table for a moment; a busy table makes the command fail, whole. */
const LOCK_LIMIT = '10s';
/** Rows that carry the id of one of the people, in any column. */
const NAMES_THEIR_ID = `exists (select 1 from unnest($1) as x(id)
  where position(x.id::text in to_jsonb(t)::text) > 0)`;
/** Rows of one kind in the copy of a person's data: the latest ones, and the copy says so. */
const COPY_ROWS = 2000;

/**
 * Where each module declares the personal data it keeps, so a reviewed deletion reaches every
 * module without anybody writing another module's tables by hand, and a copy of a person's data can
 * be put together. The declarations are complete by test: a new text or JSON column has to be
 * listed by its module or named as holding nothing personal (`personal-data-catalogue.spec.ts`).
 */
@Injectable()
export class PersonalDataRegistry {
  private readonly maps = new Map<string, PersonalDataMap>([
    [KERNEL_PERSONAL_DATA.module, KERNEL_PERSONAL_DATA],
  ]);

  register(map: PersonalDataMap): void {
    if (this.maps.has(map.module)) {
      throw new Error(`module ${map.module} already declared its personal data`);
    }
    this.maps.set(map.module, map);
  }

  list(): PersonalDataMap[] {
    return [...this.maps.values()].sort((a, b) => a.module.localeCompare(b.module));
  }

  async blockers(trx: Trx, scope: PrivacyScope): Promise<PrivacyBlocker[]> {
    const found: PrivacyBlocker[] = [];
    for (const map of this.list()) found.push(...((await map.blockers?.(trx, scope)) ?? []));
    return found;
  }

  /** How long an erasure may wait, set first in its transaction; then it fails, whole. */
  async limitWaiting(trx: Trx): Promise<void> {
    await sql`select set_config('statement_timeout', ${STATEMENT_LIMIT}, true),
                     set_config('lock_timeout', ${LOCK_LIMIT}, true)`.execute(trx);
  }

  /**
   * Removes the people's words from every module's tables, in the caller's transaction, which must
   * hold an open `privacy_erasures` row (the database refuses otherwise). Answers how many rows
   * changed per table.
   */
  async erase(trx: Trx, scope: PrivacyScope, terms: ErasureTerms): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    const run = async (
      table: string,
      rows: string | null,
      erase: readonly string[],
      redact: readonly string[],
      loose: boolean,
      ids: readonly string[] = scope.personIds,
    ) => {
      const result = await sql<{ changed: number }>`
        select privacy_erase_text(
          ${scope.organizationId}::uuid, ${table}, ${rows},
          ${[...ids]}::uuid[], ${[...scope.accountIds]}::uuid[],
          ${[...erase]}::text[], ${[...redact]}::text[],
          ${JSON.stringify(terms.names)}::jsonb,
          ${loose ? terms.looseContacts : terms.contacts}::text[],
          ${loose ? terms.looseSearch : terms.search}, ${loose}
        ) as changed`.execute(trx);
      const changed = Number(result.rows[0]?.changed ?? 0);
      if (changed > 0) counts[table] = (counts[table] ?? 0) + changed;
    };
    for (const map of this.list()) await map.end?.(trx, scope);
    const related = await this.related(trx, scope);
    for (const map of this.list()) {
      for (const { table, column, redact } of map.linked ?? []) {
        await run(
          table,
          `t.${column}::text in (select x.id::text from unnest($1) as x(id))`,
          [],
          redact,
          true,
          related,
        );
      }
    }
    for (const map of this.list()) {
      for (const record of map.records ?? []) {
        if (!record.erase?.length && !record.redact?.length) continue;
        await run(record.table, record.about, record.erase ?? [], record.redact ?? [], true);
      }
    }
    for (const map of this.list()) {
      for (const [table, columns] of Object.entries(map.text)) {
        await run(table, NAMES_THEIR_ID, [], columns, true);
        await run(table, null, [], columns, false);
      }
    }
    return counts;
  }

  /** The ids of every record of the modules that is about one of the people. */
  private async related(trx: Trx, scope: PrivacyScope): Promise<string[]> {
    const ids = new Set<string>([...scope.personIds, ...scope.accountIds]);
    const add = async (table: string, about: string) => {
      const { rows } = await sql<{ id: string }>`
        select r.row ->> 'id' as id
          from (select to_jsonb(t) as row from ${sql.table(table)} t where ${bound(about, scope)}) r
         where coalesce(r.row ->> 'organization_id', ${scope.organizationId}) = ${scope.organizationId}
           and r.row ->> 'id' ~ '^[0-9a-f-]{36}$'`.execute(trx);
      for (const row of rows) ids.add(row.id);
    };
    for (const map of this.list()) {
      if (map.module === KERNEL_PERSONAL_DATA.module) continue;
      for (const record of map.records ?? []) await add(record.table, record.about);
      for (const table of Object.keys(map.text)) await add(table, NAMES_THEIR_ID);
    }
    return [...ids];
  }

  /**
   * What the modules keep about these people and they may read, for the copy they asked for.
   * `names` says whose each record is; a copy about one person needs none.
   */
  async copy(
    trx: Trx,
    scope: PrivacyScope,
    names: ReadonlyMap<string, string> = new Map(),
  ): Promise<PersonalDataSection[]> {
    const sections: PersonalDataSection[] = [];
    for (const map of this.list()) {
      for (const record of map.records ?? []) {
        if (!record.copy) continue;
        const { person } = record.copy;
        const columns = [
          ...(person && names.size > 0 ? [['person', person] as const] : []),
          ...Object.entries(record.copy.columns),
        ];
        const picked = sql.join(
          columns.map(([label, column]) => sql`${sql.lit(label)}, ${bound(column, scope)}`),
        );
        const result = await sql<{ row: Record<string, unknown> }>`
          select json_build_object(${picked}) as row
            from ${sql.table(record.table)} as t
           where t.organization_id = ${scope.organizationId}
             and (${bound(record.copy.rows ?? record.about, scope)})
           order by t.id desc
           limit ${COPY_ROWS + 1}`.execute(trx);
        if (result.rows.length === 0) continue;
        const more = result.rows.length > COPY_ROWS;
        sections.push({
          title: record.copy.title + (more ? ` (the latest ${COPY_ROWS}, there are more)` : ''),
          rows: result.rows
            .slice(0, COPY_ROWS)
            .reverse()
            .map(({ row }) =>
              'person' in row ? { ...row, person: names.get(String(row['person'])) ?? null } : row,
            ),
        });
      }
    }
    return sections;
  }
}

/** A module's SQL with its placeholders bound. */
function bound(text: string, scope: PrivacyScope) {
  const parts = text.split(/(\$[123])/);
  return sql.join(
    parts.map((part) =>
      part === '$1'
        ? sql`${[...scope.personIds]}::uuid[]`
        : part === '$2'
          ? sql`${[...scope.accountIds]}::uuid[]`
          : part === '$3'
            ? sql`${[...scope.askedBy]}::uuid[]`
            : sql.raw(part),
    ),
    sql.raw(' '),
  );
}

/** Declares a module's personal data; one line in the module's `providers`. */
export const personalData = (map: PersonalDataMap): Provider => ({
  provide: Symbol(`personal-data:${map.module}`),
  inject: [PersonalDataRegistry],
  useFactory: (registry: PersonalDataRegistry) => {
    registry.register(map);
    return map;
  },
});
