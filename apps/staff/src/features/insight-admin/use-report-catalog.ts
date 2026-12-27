import { usePermissions } from '../../api/permissions';
import type { ReportCatalogEntry } from './labels';

/**
 * The reports the viewer's role may open (SPK-UX-005): a picker never offers one the API would
 * refuse. Before the role view has loaded every report is listed.
 */
export function useReportCatalog(
  entries: readonly ReportCatalogEntry[],
): readonly ReportCatalogEntry[] {
  const permissions = usePermissions();
  const mine = entries.filter((entry) => permissions.isPermitted(entry.view) !== false);
  return mine.length > 0 ? mine : entries;
}
