/**
 * SCR-S-46 audited privileged actions (§4.14, §2.1, SPK-STAFF-004; SPK-UX-008, SPK-UX-009): the
 * audit records browser over `GET /v1/audit-records` (K-08), newest first with the API's cursor.
 *
 * - Nothing is read until "Show records" is pressed. Filters (target type and id, actor person,
 *   found by name through `GET /v1/people` or entered by id, action, operation, correlation,
 *   occurred from and to) are applied then, and pressing it again reads the first page again, so
 *   each read is one deliberate audited read (the API audits every read of the audit); a loaded
 *   list is not re-read on window focus or reconnect. Filters stay in page state, never in the
 *   address.
 * - Ids are checked before anything is sent; the API's VALIDATION_FAILED is shown with its field
 *   messages.
 * - ACCESS_DENIED (core.view_audit: general manager and system administration, Proposed) is "not
 *   available to you" with the API's message; offline shows what was loaded with its age.
 */
import { useState, type FormEvent } from 'react';
import {
  AuditRecordList,
  useFreshAuditRead,
  type AuditFilters,
} from '../../features/insight-admin/audit';
import { SelectField, TextField } from '../../features/insight-admin/fields';
import { usePermissions } from '../../api/permissions';
import { actionLabel } from '../../ui/codes';
import { localDateTimeToInstant, UUID_PATTERN } from '../../features/insight-admin/format';
import { AdminNav } from '../../features/insight-admin/nav';
import { PersonIdField } from '../../features/insight-admin/PersonSearch';
import { Button } from '../../ui/Button';
import { inputZoneHint } from '../../ui/time';

import { PageHeader } from '../../ui/Page';
interface Draft {
  targetType: string;
  targetId: string;
  actorPersonId: string;
  action: string;
  operationId: string;
  correlationId: string;
  from: string;
  to: string;
}

const EMPTY: Draft = {
  targetType: '',
  targetId: '',
  actorPersonId: '',
  action: '',
  operationId: '',
  correlationId: '',
  from: '',
  to: '',
};

/** Validates the draft and builds the API query (only the filters that were filled in). */
export function buildAuditFilters(input: Draft): {
  filters: AuditFilters | null;
  errors: Record<string, string>;
} {
  let draft = input;
  const errors: Record<string, string> = {};
  const filters: AuditFilters = {};
  const text = (key: 'targetType' | 'targetId' | 'action' | 'correlationId', max: number) => {
    const value = draft[key].trim();
    if (!value) return;
    if (value.length > max) errors[key] = `Use at most ${max} characters.`;
    else filters[key] = value;
  };
  // A kind of record is typed in words ("staff membership") and sent as the API names it.
  if (draft.targetType.trim()) {
    draft = {
      ...draft,
      targetType: draft.targetType
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/gu, '_'),
    };
  }
  text('targetType', 100);
  text('targetId', 200);
  text('action', 200);
  text('correlationId', 200);
  for (const key of ['actorPersonId', 'operationId'] as const) {
    const value = draft[key].trim();
    if (!value) continue;
    if (!UUID_PATTERN.test(value)) errors[key] = 'Enter the full reference.';
    else filters[key] = value;
  }
  const from = draft.from ? localDateTimeToInstant(draft.from) : null;
  const to = draft.to ? localDateTimeToInstant(draft.to) : null;
  if (draft.from && !from) errors.from = 'Enter a valid start.';
  if (draft.to && !to) errors.to = 'Enter a valid end.';
  if (from && to && to <= from) errors.to = 'The end must be after the start.';
  if (from) filters.from = from;
  if (to) filters.to = to;
  return { filters: Object.keys(errors).length > 0 ? null : filters, errors };
}

export function AuditRecordsScreen() {
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [errors, setErrors] = useState<Record<string, string>>({});
  // null until "Show records" is first pressed: opening the page reads nothing (§4.14).
  const [applied, setApplied] = useState<AuditFilters | null>(null);
  const fresh = useFreshAuditRead();
  // Actions are chosen by their words; the action id is what the filter sends (walkthrough
  // wording: never "identity.manage_staff_membership" on the screen).
  const permissions = usePermissions();
  const actionOptions = [
    ...new Set([
      ...(permissions.data?.actions ?? []).map((a) => a.id),
      ...(permissions.data?.conditionalActions ?? []).map((a) => a.id),
    ]),
  ]
    .map((id) => ({ value: id, label: actionLabel(id) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildAuditFilters(draft);
    setErrors(built.errors);
    if (built.filters) {
      fresh(built.filters);
      setApplied(built.filters);
    }
  };
  const clear = () => {
    setDraft(EMPTY);
    setErrors({});
    setApplied(null);
  };
  return (
    <section aria-labelledby="audit-title" className="ia-screen">
      <PageHeader eyebrow="Business · Administration" title="Audit records" titleId="audit-title" />
      <AdminNav />
      <p className="caption">
        Privileged actions as they were recorded, newest first. Reading the audit is itself an
        audited action.
      </p>
      <form className="ia-form" onSubmit={submit} aria-label="Filter audit records" noValidate>
        <div className="ia-filters">
          <TextField
            label="Kind of record"
            value={draft.targetType}
            onChange={(targetType) => set({ targetType })}
            hint="In words, for example “staff membership” or “capability”."
            error={errors.targetType}
          />
          <TextField
            label="Record reference"
            value={draft.targetId}
            onChange={(targetId) => set({ targetId })}
            hint="The reference shown on the record’s page or in a message."
            error={errors.targetId}
          />
          <PersonIdField
            label="Person who acted"
            who="the person who acted"
            value={draft.actorPersonId}
            onChange={(actorPersonId) => set({ actorPersonId })}
            error={errors.actorPersonId}
          />
          <SelectField
            label="Action"
            value={draft.action}
            onChange={(action) => set({ action })}
            placeholder="Any action"
            options={actionOptions}
            error={errors.action}
          />
          <TextField
            label="Operation reference"
            value={draft.operationId}
            onChange={(operationId) => set({ operationId })}
            error={errors.operationId}
          />
          <TextField
            label="Correlation reference"
            value={draft.correlationId}
            onChange={(correlationId) => set({ correlationId })}
            hint="The reference an error message gave."
            error={errors.correlationId}
          />
          <TextField
            label="Occurred from"
            type="datetime-local"
            value={draft.from}
            onChange={(from) => set({ from })}
            hint={inputZoneHint(null)}
            error={errors.from}
          />
          <TextField
            label="Occurred before"
            type="datetime-local"
            value={draft.to}
            onChange={(to) => set({ to })}
            hint={inputZoneHint(null)}
            error={errors.to}
          />
        </div>
        <div className="ia-actions">
          <Button type="submit">Show records</Button>
          <Button variant="secondary" onClick={clear}>
            Clear filters
          </Button>
        </div>
      </form>
      <section className="ia-section" aria-labelledby="audit-results-title">
        <h3 id="audit-results-title">Records</h3>
        {applied ? (
          <AuditRecordList
            key={JSON.stringify(applied)}
            filters={applied}
            label="Audit records"
            emptyText="No audited action matches these filters."
          />
        ) : (
          <p className="caption" data-testid="audit-not-read">
            No records are shown. Choose filters, or none for every record, and press “Show
            records”.
          </p>
        )}
      </section>
    </section>
  );
}
