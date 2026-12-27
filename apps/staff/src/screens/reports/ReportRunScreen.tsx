/**
 * SCR-S-45 stored report run (SPK-REPORT-007 "reports must be reproducible after corrections";
 * SPK-REPORT-001): the run exactly as produced (`GET /v1/reports/runs/{id}`): parameters, as-of
 * instant, the metric definition versions it cites, the requester, the result digest and the
 * figures. The view permission is re-checked by the API on every read, and a run the viewer may
 * not see is answered NOT_FOUND and shown as not available without implying it exists (§4.10).
 * Exports of the run are made on the exports page, which holds the one-time download token.
 */
import { Link, useParams } from 'react-router';
import { ActorName } from '../../features/operations/ActorName';
import { useApiQuery } from '../../api/useApiQuery';
import { useFacilityChoices } from '../../features/insight-admin/facilities';
import { InsightQueryBoundary } from '../../features/insight-admin/feedback';
import { formatInstant, formatScalar } from '../../features/insight-admin/format';
import { POINT_IN_TIME_LABELS, reportTitle } from '../../features/insight-admin/labels';
import { ReportsNav } from '../../features/insight-admin/nav';
import { ReportView } from '../../features/insight-admin/ReportView';
import { useMayOpen } from '../../navigation/screen-reads';
import { PageHeader } from '../../ui/Page';
/** Parameter names in words (walkthrough wording: never `facilityId: <uuid>`). */
const PARAMETER_LABELS: Readonly<Record<string, string>> = {
  facilityId: 'Facility',
  from: 'From',
  to: 'To',
  date: 'Date',
  asOf: 'As of',
};

function parameterText(
  key: string,
  value: unknown,
  facilityName: (id: string) => string,
  timeZone: string | null,
): string {
  const label =
    PARAMETER_LABELS[key] ?? sentence(key.replace(/([a-z])([A-Z])/gu, '$1 $2').toLowerCase());
  if (key === 'facilityId' && typeof value === 'string') return `${label}: ${facilityName(value)}`;
  if (key === 'asOf' && typeof value === 'string')
    return `${label}: ${formatInstant(value, timeZone)}`;
  return `${label}: ${formatScalar(value, timeZone)}`;
}

function sentence(text: string): string {
  return text ? `${text[0]!.toUpperCase()}${text.slice(1)}` : text;
}

export function ReportRunScreen() {
  const { runId = '' } = useParams();
  const { choices } = useFacilityChoices();
  const mayOpen = useMayOpen();
  const facilityName = (id: string) => choices.find((c) => c.id === id)?.label ?? 'A facility';
  const run = useApiQuery({
    path: '/reports/runs/{id}',
    request: { path: { id: runId } },
    enabled: runId.length > 0,
  });
  return (
    <section aria-labelledby="run-title" className="ia-screen">
      <PageHeader eyebrow="Business · Reports" title="Stored report run" titleId="run-title" />
      <ReportsNav />
      <InsightQueryBoundary
        query={run}
        label="the stored run"
        empty={{ title: 'Not available', description: '' }}
      >
        {(data) => (
          <>
            <dl className="ia-dl">
              <dt>Report</dt>
              <dd>{reportTitle(data.reportKey)}</dd>
              <dt>As of</dt>
              <dd>{formatInstant(data.asOf, data.result.scope.timezone)}</dd>
              <dt>Produced</dt>
              <dd>{formatInstant(data.producedAt, data.result.scope.timezone)}</dd>
              <dt>Requested by</dt>
              <dd>
                <ActorName actor={data.requestedBy} />
              </dd>
              <dt>Reproducibility</dt>
              <dd>{POINT_IN_TIME_LABELS[data.pointInTime]}</dd>
              {/* The digest is how a rerun is compared, not words (walkthrough wording): it stays on
                  the element for support. */}
              <dt>Integrity check</dt>
              <dd data-testid="run-digest" data-digest={data.resultDigest}>
                Recorded: a rerun of this report is compared against these figures
              </dd>
              <dt>Metric definitions cited</dt>
              <dd>{data.metricDefinitionIds.length}</dd>
              <dt>Parameters</dt>
              <dd>
                {Object.entries(data.parameters)
                  .map(([key, value]) =>
                    parameterText(key, value, facilityName, data.result.scope.timezone),
                  )
                  .join(' · ')}
              </dd>
              {data.reproducesRunId ? (
                <>
                  <dt>Reproduces</dt>
                  <dd>
                    <Link to={`/reports/runs/${data.reproducesRunId}`}>
                      An earlier run of this report
                    </Link>
                    {data.reproductionMatched === null
                      ? ''
                      : data.reproductionMatched
                        ? ': figures matched'
                        : ': figures differed'}
                  </dd>
                </>
              ) : null}
            </dl>
            {mayOpen('/reports/exports') ? (
              <p>
                <Link to={`/reports/exports?run=${data.id}`}>
                  {data.pointInTime === 'none' ? 'Export this run' : 'Export or reproduce this run'}
                </Link>
              </p>
            ) : null}
            <ReportView report={data.result} />
          </>
        )}
      </InsightQueryBoundary>
    </section>
  );
}
