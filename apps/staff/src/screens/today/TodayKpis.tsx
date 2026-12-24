/**
 * The KPI tiles of S 1a (S 1d shows the first two), each with a second line that answers
 * "is that bad?":
 *
 * - Checked in: arrivals recorded today (`GET /v1/facilities/{id}/occupancy`) of those expected
 *   (`GET /v1/reports/expected-arrivals`, MET-004), with a bar;
 * - Spaces in use: top-level spaces with an activity now, of all, how many closed, and the
 *   busiest two hours of the day ("Peak 4-6 PM: all 8 booked");
 * - Open issues: what "Needs action" lists, how many block a start in the next hour, and the
 *   oldest one's age;
 * - Taken today: the money received today (`GET /v1/reports/payment-reconciliation`, MET-050:
 *   customer payments, at the desk and online, and the register), with what was taken back beside
 *   it and payment outcomes still unknown from the Today feed. That report is for the whole
 *   organization, and the tile says so where there is more than one facility: somebody who sees one
 *   facility only reads its sales, as "Sold today" (`GET /v1/reports/sales-by-product-line`), with
 *   the fees charged today apart: they are no order, and a fee staff charged was not sold online.
 *
 * A figure the viewer's role does not read has no tile, and its read is never made, so the screen
 * causes no refusal (SPK-UX-005; tour issue 15: the front desk and the sales, a financial report).
 * A read the API refuses all the same shows "Not available to you", never zero (§4.10); one that
 * failed says so, so that an outage is not taken for a missing role (SPK-UX-006). A changed
 * figure flashes for 1 s (`Flash`).
 */
import type { ApiError, Schema } from '@sportspark/api-client';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { useFacilities } from '../../features/registration-finance/facilities';
import { minorDigits } from '../../features/registration-finance/format';
import { addDaysToLocalDate, startOfLocalDay } from '../../features/schedule-facilities/time';
import { Flash } from '../../ui/Flash';
import { Kpi, KpiRow } from '../../ui/Page';
import { Skeleton } from '../../ui/Skeleton';
import { formatMinutes } from '../../ui/time';
import { localClock, type IssueCard, type TodayFacility } from './today-model';

type Report = Schema<'ReportResponse'>;

const SALES_VIEW_ACTION = 'reporting.view_financial_reports';
const OCCUPANCY_VIEW_ACTION = 'entry.read_occupancy';
const ARRIVALS_VIEW_ACTION = 'reporting.view_operations_reports';

const unreadable = (error: ApiError): string =>
  error.isPermissionRestriction
    ? 'Not available to you'
    : 'Not updated: the service did not answer';

/** A tile amount from minor units with the currency's own exponent (SPK-PAY-001). */
function money(minor: number, currency: string): string {
  const digits = minorDigits(currency);
  const unit = 10 ** digits;
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    minimumFractionDigits: minor % unit === 0 ? 0 : digits,
    maximumFractionDigits: minor % unit === 0 ? 0 : digits,
  }).format(minor / unit);
}

function hourWord(instant: number, timeZone: string, meridiem: boolean): string {
  const { h } = localClock(new Date(instant), timeZone);
  const twelve = h % 12 === 0 ? 12 : h % 12;
  return meridiem ? `${twelve} ${h < 12 ? 'AM' : 'PM'}` : String(twelve);
}

export function salesOf(report: Report | undefined): {
  total: number;
  pos: number;
  online: number;
  fees: number;
  currency: string;
} | null {
  if (!report) return null;
  let pos = 0;
  let online = 0;
  let fees = 0;
  let currency = 'USD';
  for (const row of report.rows) {
    const minor = typeof row['salesMinor'] === 'number' ? row['salesMinor'] : 0;
    if (typeof row['currency'] === 'string') currency = row['currency'];
    if (typeof row['source'] === 'string' && row['source'].startsWith('point_of_sale'))
      pos += minor;
    else if (row['source'] === 'charge') fees += minor;
    else online += minor;
  }
  return { total: pos + online + fees, pos, online, fees, currency };
}

/** Money received in the period, per MET-050's own series; register returns and refunds stay apart. */
export function moneyOf(report: Report | undefined): {
  total: number;
  payments: number;
  register: number;
  takenBack: number;
  currency: string;
} | null {
  if (!report) return null;
  const sums = { payments: 0, register: 0, takenBack: 0 };
  let currency = 'USD';
  for (const v of report.values) {
    if (v.metric !== 'MET-050' || typeof v.value !== 'number') continue;
    const series = v.dimensions['series'];
    if (series === 'receipts') sums.payments += v.value;
    else if (series === 'pos_card' || series === 'pos_drawer') sums.register += v.value;
    else if (series === 'desk_taken_back') sums.takenBack += v.value;
    else continue;
    if (v.currency) currency = v.currency;
  }
  return { total: sums.payments + sums.register, ...sums, currency };
}

export function TodayKpis({
  facility,
  cards,
  showsSpaces,
  space,
  peak,
  unknownOutcomes,
  phone = false,
}: {
  facility: TodayFacility;
  cards: readonly IssueCard[];
  /** Whether the viewer may read which spaces are in use. */
  showsSpaces: boolean;
  space: { inUse: number; total: number; closed: number } | null;
  peak: { start: number; booked: number; total: number } | null;
  unknownOutcomes: number;
  phone?: boolean;
}) {
  const permissions = usePermissions();
  const { facilities } = useFacilities();
  // A figure the viewer's role may not read has no tile, and is not asked for (SPK-UX-005).
  const showsArrivals =
    permissions.isPermitted(OCCUPANCY_VIEW_ACTION, facility.facilityId) !== false;
  const occupancy = useApiQuery({
    path: '/facilities/{id}/occupancy',
    request: { path: { id: facility.facilityId } },
    enabled: permissions.mayRead(OCCUPANCY_VIEW_ACTION, facility.facilityId),
    refetchInterval: 60_000,
  });
  const expected = useApiQuery({
    path: '/reports/expected-arrivals',
    request: { query: { facilityId: facility.facilityId, date: facility.localDate } },
    enabled: showsArrivals && permissions.mayRead(ARRIVALS_VIEW_ACTION, facility.facilityId),
    staleTime: 5 * 60_000,
  });
  const maySeeSales = permissions.isPermitted(SALES_VIEW_ACTION, facility.facilityId);
  const salesPermission = permissions.actionPermission(SALES_VIEW_ACTION);
  const wholeOrganization =
    salesPermission?.kind === 'outright' && salesPermission.facilityIds === null;
  const sales = useApiQuery({
    path: '/reports/sales-by-product-line',
    request: {
      query: { facilityId: facility.facilityId, from: facility.localDate, to: facility.localDate },
    },
    enabled: !phone && maySeeSales === true && !wholeOrganization,
    refetchInterval: 60_000,
  });
  const received = useApiQuery({
    path: '/reports/payment-reconciliation',
    request: {
      query: {
        periodStart: startOfLocalDay(facility.localDate, facility.timezone),
        periodEnd: startOfLocalDay(addDaysToLocalDate(facility.localDate, 1), facility.timezone),
      },
    },
    enabled: !phone && maySeeSales === true && wholeOrganization,
    refetchInterval: 60_000,
  });

  const arrived = occupancy.data?.arrivals.people ?? null;
  const expectedCount =
    expected.data?.values.find(
      (v) => v.metric === 'MET-004' && Object.keys(v.dimensions).length === 0,
    )?.value ?? null;
  const pct =
    arrived !== null && expectedCount
      ? Math.min(100, Math.round((arrived / expectedCount) * 100))
      : 0;

  const blocking = cards.filter((c) => c.blocking);
  const firstBlock = blocking.find((c) => c.startAt);
  const oldest = Math.max(0, ...cards.map((c) => c.item?.ageMinutes ?? 0));
  const sold = salesOf(sales.data);
  const moneyIn = moneyOf(received.data);
  const takings = wholeOrganization ? received : sales;
  const taken = wholeOrganization ? moneyIn : sold;

  const pending = (q: { isPending: boolean; error: unknown }) => q.isPending && !q.error;

  return (
    <KpiRow label="Today at a glance">
      {showsArrivals ? (
        <Kpi
          icon="how_to_reg"
          tone="success"
          label="Checked in"
          value={
            pending(occupancy) ? (
              <Skeleton width={56} height={28} />
            ) : arrived === null ? (
              '—'
            ) : (
              <Flash value={arrived}>{arrived}</Flash>
            )
          }
          sub={
            occupancy.error
              ? unreadable(occupancy.error)
              : expectedCount !== null
                ? phone
                  ? `/ ${expectedCount}`
                  : `of ${expectedCount} expected today`
                : phone
                  ? null
                  : 'expected count not available'
          }
          footer={
            phone || expectedCount === null || arrived === null ? null : (
              <span
                className="kpi-bar"
                role="progressbar"
                aria-label="Checked in of expected"
                aria-valuenow={pct}
                aria-valuemin={0}
                aria-valuemax={100}
              >
                <span style={{ width: `${pct}%` }} />
              </span>
            )
          }
        />
      ) : null}
      {showsSpaces ? (
        <Kpi
          icon="stadium"
          tone="info"
          label="Spaces in use"
          value={
            space ? (
              <Flash value={space.inUse}>{space.inUse}</Flash>
            ) : (
              <Skeleton width={40} height={28} />
            )
          }
          sub={
            space
              ? phone
                ? `/ ${space.total}`
                : `of ${space.total}${space.closed > 0 ? ` · ${space.closed} closed` : ''}`
              : null
          }
          footer={
            phone || !peak ? null : (
              <span className="kpi-foot">
                Peak {hourWord(peak.start, facility.timezone, false)}–
                {hourWord(peak.start + 2 * 3_600_000, facility.timezone, true)}:{' '}
                {peak.booked === peak.total
                  ? `all ${peak.total} booked`
                  : `${peak.booked} of ${peak.total} booked`}
              </span>
            )
          }
        />
      ) : null}
      {phone ? null : (
        <Kpi
          icon="report"
          tone="danger"
          label="Open issues"
          value={<Flash value={cards.length}>{cards.length}</Flash>}
          sub={
            firstBlock ? (
              <span className="kpi-bad">
                <span aria-hidden="true">✕</span> {blocking.length}{' '}
                {blocking.length === 1 ? 'blocks' : 'block'} a{' '}
                {new Intl.DateTimeFormat('en-US', {
                  hour: 'numeric',
                  minute: '2-digit',
                  timeZone: facility.timezone,
                }).format(new Date(firstBlock.startAt!))}{' '}
                start
              </span>
            ) : cards.length === 0 ? (
              'nothing waiting'
            ) : (
              'none blocks a start'
            )
          }
          footer={
            cards.length > 0 && oldest > 0 ? (
              <span className="kpi-foot">Oldest open {formatMinutes(oldest)}</span>
            ) : null
          }
        />
      )}
      {phone || maySeeSales === false ? null : (
        <Kpi
          icon="payments"
          tone="warning"
          label={wholeOrganization ? 'Taken today' : 'Sold today'}
          value={
            maySeeSales === undefined || pending(takings) ? (
              <Skeleton width={90} height={28} />
            ) : taken ? (
              <Flash value={taken.total}>{money(taken.total, taken.currency)}</Flash>
            ) : (
              '—'
            )
          }
          sub={
            takings.error ? (
              unreadable(takings.error)
            ) : unknownOutcomes > 0 ? (
              <span>
                <span aria-hidden="true">▲</span> {unknownOutcomes}{' '}
                {unknownOutcomes === 1 ? 'outcome' : 'outcomes'} unknown
              </span>
            ) : null
          }
          footer={
            moneyIn ? (
              <span className="kpi-foot">
                {facilities.length > 1 ? 'all facilities · ' : ''}
                payments {money(moneyIn.payments, moneyIn.currency)} · register{' '}
                {money(moneyIn.register, moneyIn.currency)}
                {moneyIn.takenBack > 0
                  ? ` · taken back ${money(moneyIn.takenBack, moneyIn.currency)}`
                  : ''}
              </span>
            ) : sold ? (
              <span className="kpi-foot">
                POS {money(sold.pos, sold.currency)} · online {money(sold.online, sold.currency)}
                {sold.fees > 0 ? ` · fees charged ${money(sold.fees, sold.currency)}` : ''}
              </span>
            ) : null
          }
        />
      )}
    </KpiRow>
  );
}
