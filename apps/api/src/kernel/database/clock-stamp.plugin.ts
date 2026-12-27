/**
 * The demo clock reaches the database's creation stamps (development only; management walkthrough
 * issue 5). Every table stamps `created_at` with `default now()`, the database's real time, while
 * services stamp every other instant from the injected `Clock`. Under `SPORTSPARK_DEMO_TIME_SHIFT_MS`
 * the two differ by the shift, so a record read "created" hours away from its own "unknown since",
 * "raised" or "started" times, in an impossible order. With the shift on, this plugin writes
 * `created_at` from the injected clock on every insert that leaves it to the default (one value
 * per statement, as `now()` is one value per transaction). Without the shift it is not installed:
 * production and the tests keep the database's own stamp.
 *
 * Only `created_at` is stamped: `updated_at` is set by the `touch_updated_at` trigger on every
 * update and stays database time (pending: the trigger cannot read the injected clock).
 */
import {
  ColumnNode,
  InsertQueryNode,
  OperationNodeTransformer,
  PrimitiveValueListNode,
  ValueListNode,
  ValueNode,
  ValuesNode,
  sql,
  type Kysely,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryId,
  type QueryResult,
  type RawBuilder,
  type RootOperationNode,
  type UnknownRow,
} from 'kysely';
import { OffsetClock, type Clock } from '../clock';

/** The stamped column. */
export const CLOCK_STAMPED_COLUMN = 'created_at';

class StampTransformer extends OperationNodeTransformer {
  constructor(
    private readonly tables: ReadonlySet<string>,
    private readonly now: () => Date,
  ) {
    super();
  }

  protected override transformInsertQuery(
    node: InsertQueryNode,
    queryId?: QueryId,
  ): InsertQueryNode {
    const base = super.transformInsertQuery(node, queryId);
    const table = base.into?.table.identifier.name;
    if (!table || !this.tables.has(table)) return base;
    const columns = base.columns;
    if (!columns || columns.some((c) => c.column.name === CLOCK_STAMPED_COLUMN)) return base;
    const values = base.values;
    if (!values || !ValuesNode.is(values)) return base; // insert … select, default values: left alone
    const at = this.now();
    return InsertQueryNode.cloneWith(base, {
      columns: [...columns, ColumnNode.create(CLOCK_STAMPED_COLUMN)],
      values: ValuesNode.create(
        values.values.map((row) =>
          PrimitiveValueListNode.is(row)
            ? PrimitiveValueListNode.create([...row.values, at])
            : ValueListNode.create([...row.values, ValueNode.create(at)]),
        ),
      ),
    });
  }
}

export class ClockStampPlugin implements KyselyPlugin {
  private readonly transformer: StampTransformer;

  constructor(tables: ReadonlySet<string>, clock: Clock) {
    this.transformer = new StampTransformer(tables, () => clock.now());
  }

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    return this.transformer.transformNode(args.node, args.queryId);
  }

  transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return Promise.resolve(args.result);
  }
}

/** The tables whose `created_at` defaults to the database's `now()`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- any database: only raw SQL is run
export async function clockStampedTables(db: Kysely<any>): Promise<Set<string>> {
  const rows = await sql<{ table_name: string }>`
    select table_name from information_schema.columns
    where table_schema = current_schema()
      and column_name = ${CLOCK_STAMPED_COLUMN}
      and data_type = 'timestamp with time zone'
      and lower(column_default) in ('now()', 'current_timestamp')
  `.execute(db);
  return new Set(rows.rows.map((r) => r.table_name));
}

/**
 * "Now" in the frame `created_at` is stamped in, for a query that ages rows by it: the database's
 * `now()`, or the injected clock's time under the demo shift (the only time `OffsetClock` is
 * injected and this plugin is installed).
 */
export function creationStampNow(clock: Clock): RawBuilder<Date> {
  return clock instanceof OffsetClock ? sql<Date>`${clock.now()}::timestamptz` : sql<Date>`now()`;
}
