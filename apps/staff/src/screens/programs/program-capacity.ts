/**
 * Capacity-first program summaries for the programs list (SCR-S-14, SPK-CAT-001, SPK-REG-008):
 * derived only from what the API returns, the staff offering list (`GET /v1/offerings?view=staff`)
 * and the offering capacity pools (`GET /v1/capacity-pools?scopeType=offering`: capacity,
 * committed, held). The first registration makes an offering's pools; until then its places are the
 * capacity set on the offering, with nobody in them. Nothing is estimated: an offering with
 * neither shows no meter.
 */
import type { Schema } from '@sportspark/api-client';

export type ListedOffering = Schema<'OfferingListItem'>;
export type Pool = Schema<'CapacityPool'>;
/** The facts of a pool the summaries count from; an offering without pools yet answers them too. */
export type PoolFacts = Pick<
  Pool,
  | 'unit'
  | 'constraintKind'
  | 'capacity'
  | 'committed'
  | 'held'
  | 'participantsPerStaff'
  | 'staffCount'
>;
export type Sport = 'soccer' | 'basketball' | 'futsal' | 'camp' | 'other';

export interface CapacityTotal {
  unit: Pool['unit'];
  capacity: number;
  committed: number;
  held: number;
}

export interface ProgramSummary {
  offerings: ListedOffering[];
  /** The unit with the most places across the program's offerings, summed. */
  capacity: CapacityTotal | null;
  /** Further units the program's pools count in (not added into `capacity`). */
  otherUnits: number;
  minPrice: { minor: number; currency: string } | null;
  openCount: number;
}

/** Colour family of a program card: camps first, then the sport the activity type names. */
export function sportOf(
  program: { activityType: string; format?: string | null },
  offerings: readonly { kind: string }[],
): Sport {
  const text = `${program.activityType} ${program.format ?? ''}`.toLowerCase();
  if (offerings.some((o) => o.kind === 'camp') || text.includes('camp')) return 'camp';
  if (text.includes('basket') || text.includes('hoop')) return 'basketball';
  if (text.includes('futsal')) return 'futsal';
  if (text.includes('soccer') || text.includes('football')) return 'soccer';
  return 'other';
}

export const SPORT_ICON = {
  soccer: 'sports_soccer',
  futsal: 'sports_soccer',
  basketball: 'sports_basketball',
  camp: 'wb_sunny',
  other: 'school',
} as const;

/** Offering-scoped pools of one offering. */
export function poolsOf(offeringId: string, pools: readonly Pool[]): Pool[] {
  return pools.filter((p) => p.offeringId === offeringId && p.scopeType === 'offering');
}

/**
 * An offering's pools, and for a unit without one the capacity set on the offering, nobody in it
 * yet: the API makes the pools with the first registration, one for the places and one for the
 * staffing ratio, and these are the same numbers (SPK-REG-008, SPK-YOUTH-002). Seats of single
 * sessions are not counted here.
 */
export function placesOf(
  offering: Pick<ListedOffering, 'id' | 'capacity'> & {
    staff?: Pick<Schema<'OfferingStaffDetails'>, 'capacityUnits'> | null;
  },
  pools: readonly Pool[],
): PoolFacts[] {
  const made = poolsOf(offering.id, pools);
  const none = { committed: 0, held: 0 };
  const units: Schema<'OfferingStaffDetails'>['capacityUnits'] =
    offering.staff?.capacityUnits ?? offering.capacity;
  const unused = units
    .filter((u) => u.unit !== 'session_seats' && !made.some((p) => p.unit === u.unit))
    .flatMap((u): PoolFacts[] => {
      const places: PoolFacts = {
        unit: u.unit,
        constraintKind: 'commercial',
        capacity: u.limit,
        participantsPerStaff: null,
        staffCount: null,
        ...none,
      };
      const ratio = u.staffingRatio?.participantsPerStaff;
      if (!ratio) return [places];
      const staffCount = Math.ceil(u.limit / ratio);
      return [
        places,
        {
          ...places,
          constraintKind: 'staffing',
          capacity: staffCount * ratio,
          participantsPerStaff: ratio,
          staffCount,
        },
      ];
    });
  return [...made, ...unused];
}

/** Why no meter is shown: places counted per session, or none set yet. */
export function noPlacesText(offerings: readonly Pick<ListedOffering, 'capacity'>[]): string {
  return offerings.some((o) => o.capacity.some((c) => c.unit === 'session_seats'))
    ? 'Places are counted for each session.'
    : 'The number of places is not set yet.';
}

/**
 * Sum pools per unit; the unit with the largest capacity leads. A place counts in two pools when a
 * staffing ratio is set: the places on sale and those the planned staff may look after. Only the
 * first are counted, so 12 places never read as 24; a unit with a staffing pool alone keeps it.
 */
export function capacityOf(all: readonly PoolFacts[]): {
  capacity: CapacityTotal | null;
  otherUnits: number;
} {
  const sold = new Set(all.filter((p) => p.constraintKind === 'commercial').map((p) => p.unit));
  const pools = all.filter((p) => p.constraintKind === 'commercial' || !sold.has(p.unit));
  const byUnit = new Map<Pool['unit'], CapacityTotal>();
  for (const pool of pools) {
    const total = byUnit.get(pool.unit) ?? {
      unit: pool.unit,
      capacity: 0,
      committed: 0,
      held: 0,
    };
    total.capacity += pool.capacity;
    total.committed += pool.committed;
    total.held += pool.held;
    byUnit.set(pool.unit, total);
  }
  const totals = [...byUnit.values()].sort((a, b) => b.capacity - a.capacity);
  return { capacity: totals[0] ?? null, otherUnits: Math.max(0, totals.length - 1) };
}

export function summarize(
  programId: string,
  offerings: readonly ListedOffering[],
  pools: readonly Pool[],
): ProgramSummary {
  const mine = offerings
    .filter((o) => o.programId === programId)
    .sort((a, b) => a.startsOn.localeCompare(b.startsOn));
  const { capacity, otherUnits } = capacityOf(mine.flatMap((o) => placesOf(o, pools)));
  let minPrice: ProgramSummary['minPrice'] = null;
  for (const o of mine) {
    if (!o.price) continue;
    if (minPrice && minPrice.currency !== o.price.currency) continue;
    if (!minPrice || o.price.basePriceMinor < minPrice.minor) {
      minPrice = { minor: o.price.basePriceMinor, currency: o.price.currency };
    }
  }
  return {
    offerings: mine,
    capacity,
    otherUnits,
    minPrice,
    openCount: mine.filter((o) => o.publicationState === 'registration_open').length,
  };
}

/** Staff planned against what the pools' participants-per-staff ratio needs at full capacity. */
export function staffing(pools: readonly PoolFacts[]): {
  planned: number;
  needed: number;
  ratios: number[];
} | null {
  const rated = pools.filter((p) => p.participantsPerStaff !== null && p.participantsPerStaff > 0);
  if (rated.length === 0) return null;
  let planned = 0;
  let needed = 0;
  for (const p of rated) {
    planned += p.staffCount ?? 0;
    needed += Math.ceil(p.capacity / (p.participantsPerStaff as number));
  }
  const ratios = [...new Set(rated.map((p) => p.participantsPerStaff as number))].sort(
    (a, b) => a - b,
  );
  return { planned, needed, ratios };
}
