/**
 * SCR-S-14 offering form: every SPK-CAT-001 field of a dated offering (name and description,
 * activity type, format, location, dates and registration window, eligibility, participation
 * entitlement, capacity units with SPK-YOUTH-002 group size and staffing ratio, required forms,
 * cancellation policy, responsible manager). Price and obligations are price rule versions on the
 * setup screen, and publication state is SCR-S-15.
 *
 * - Policies offered are the approved versions the API lists (`GET /v1/policy-versions`); the
 *   entitlement definitions are `GET /v1/entitlement-definitions`. Nothing is preset.
 * - The registration window is entered as wall-clock time in the facility's time zone when the API
 *   states it (SPK-SCHED-008), otherwise in UTC, and the label says which.
 * - The responsible manager is chosen from the staff directory of the offering's facility
 *   (`GET /v1/staff-directory`, ID-04), names and roles only, or entered as a person reference
 *   when the directory is not available to the viewer or the person is not listed. The API
 *   validates that the manager is an active person; no role is preset here.
 * - Input is kept after a validation or stale-version answer (SPK-UX-008).
 * - "Requires waiver" (SPK-REG-011, proposed amendment PA-01; DEC-095 pending): shown only while
 *   the organization has turned liability waivers on, for an offering that already exists. It is
 *   its own command (`POST /v1/offerings/{id}/required-waivers`), naming waiver families by key:
 *   the waiver's own approved version says whether a missing one warns or blocks.
 */
import type { Schema } from '@sportspark/api-client';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useOperatingFacility } from '../../features/operations/context';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useFacilities } from '../../features/registration-finance/facilities';
import {
  CheckboxGroup,
  SelectField,
  TextArea,
  TextField,
} from '../../features/registration-finance/fields';
import { instantToLocal, localToInstant } from '../../features/registration-finance/format';
import { CAPACITY_UNIT, OFFERING_KIND } from '../../features/registration-finance/labels';
import { PENDING } from '../../features/registration-finance/pending';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandFeedback';
import { optionalInt } from './ProgramsScreen';

type Offering = Schema<'Offering'>;
type CapacityUnit = Schema<'CapacityUnit'>;
type CapacityUnitKind = Schema<'CapacityUnitKind'>;
type OfferingKind = Schema<'OfferingKind'>;

export type CreateOfferingBody = Schema<'CreateOfferingRequest'>;
export type UpdateOfferingBody = Schema<'UpdateOfferingRequest'>;

interface UnitRow {
  unit: CapacityUnitKind | '';
  limit: string;
  groupSize: string;
  participantsPerStaff: string;
}

function toRows(units: readonly CapacityUnit[]): UnitRow[] {
  return units.map((u) => ({
    unit: u.unit,
    limit: String(u.limit),
    groupSize: u.groupSize?.toString() ?? '',
    participantsPerStaff: u.staffingRatio?.participantsPerStaff.toString() ?? '',
  }));
}

function usePolicyOptions(kind: 'eligibility' | 'cancellation' | 'form') {
  const policies = useApiQuery({
    path: '/policy-versions',
    request: { query: { kind, approvalStatus: 'approved', limit: 200 } },
    staleTime: 60_000,
  });
  return {
    options: (policies.data?.items ?? []).map((p) => ({
      value: p.id,
      label: `${p.title} (version ${p.version})`,
    })),
    unavailable: policies.error !== null && policies.data === undefined,
    known: policies.data !== undefined,
  };
}

/** Where the choices above come from, and the one to write when a list is still empty. */
function SetupLinks({
  noEligibility,
  noCancellation,
  noEntitlement,
}: {
  noEligibility: boolean;
  noCancellation: boolean;
  noEntitlement: boolean;
}) {
  const missing: readonly (readonly [to: string, label: string])[] = [
    ...(noEligibility ? [['/programs/policies?new=eligibility', 'who may register'] as const] : []),
    ...(noCancellation
      ? [['/programs/policies?new=cancellation', 'your cancellation terms'] as const]
      : []),
    ...(noEntitlement
      ? [['/programs/entitlements?new=1', 'what a registration gives'] as const]
      : []),
  ];
  if (missing.length === 0) {
    return (
      <p className="caption">
        Only approved versions are listed. Write or approve others under{' '}
        <Link to="/programs/policies">Policies and waivers</Link>.
      </p>
    );
  }
  return (
    <div role="note">
      <p>Nothing is approved yet for some of these. An offering needs them to be published:</p>
      <ul>
        {missing.map(([to, label]) => (
          <li key={to}>
            <Link to={to}>Write {label}</Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export const MANAGE_REQUIRED_WAIVERS_ACTION = 'catalog.manage_required_waivers';
const REQUIRED_WAIVERS_KEY = ['api', '/offerings/{id}/required-waivers'] as const;

/**
 * "Requires waiver" for an existing offering (SPK-REG-011, proposed). Absent while liability
 * waivers are turned off: nothing is shown and nothing is asked of the API.
 */
export function RequiredWaivers({
  offeringId,
  disabled,
}: {
  offeringId: string;
  disabled: boolean;
}) {
  const permissions = usePermissions();
  const enabled = permissions.isCapabilityEnabled('liability_waivers') === true;
  const required = useApiQuery({
    path: '/offerings/{id}/required-waivers',
    request: { path: { id: offeringId } },
    enabled,
  });
  const families = useApiQuery({
    path: '/policy-versions',
    request: { query: { kind: 'waiver', approvalStatus: 'approved', limit: 200 } },
    staleTime: 60_000,
    enabled,
  });
  const [chosen, setChosen] = useState<string[] | null>(null);
  const save = useApiCommand('post', '/offerings/{id}/required-waivers', {
    invalidate: [REQUIRED_WAIVERS_KEY],
  });
  if (!enabled) return null;
  const saved = (required.data?.waivers ?? []).map((w) => w.policyKey);
  const values = chosen ?? saved;
  // one option per waiver family: its newest approved version names it
  const byKey = new Map<string, { title: string; version: number }>();
  for (const version of families.data?.items ?? []) {
    const known = byKey.get(version.key);
    if (!known || version.version > known.version) {
      byKey.set(version.key, { title: version.title, version: version.version });
    }
  }
  const enforcement = new Map(
    (required.data?.waivers ?? []).map((w) => [w.policyKey, w.enforcement]),
  );
  const options = [...new Set([...byKey.keys(), ...saved])].sort().map((key) => {
    const family = byKey.get(key);
    const rule = enforcement.get(key);
    return {
      value: key,
      label: `${family?.title ?? key}${family ? ` (version ${family.version})` : ''}${
        rule ? `: a missing waiver ${rule === 'block' ? 'blocks' : 'warns'}` : ''
      }`,
    };
  });
  const mayManage = permissions.isPermitted(MANAGE_REQUIRED_WAIVERS_ACTION) === true;
  const changed = chosen !== null && [...chosen].sort().join('|') !== [...saved].sort().join('|');
  return (
    <section className="rf-panel" aria-labelledby="required-waivers-title">
      <h4 id="required-waivers-title">Requires waiver</h4>
      <p className="caption">
        A participant&apos;s waiver is judged current, lapsed or missing at registration, on rosters
        and at check-in. Whether a missing waiver warns or blocks, and how often it is renewed, is
        what the approved waiver says.
      </p>
      {required.error && required.data === undefined ? (
        <CommandError error={required.error} onRetry={() => void required.refetch()} />
      ) : (
        <CheckboxGroup
          legend="Waivers this offering requires"
          hint={
            families.error && families.data === undefined
              ? 'Waivers are not available to you.'
              : options.length === 0
                ? 'No approved waiver exists yet.'
                : undefined
          }
          options={options}
          values={values}
          onChange={setChosen}
        />
      )}
      {families.data && options.length === 0 ? (
        <p>
          <Link to="/programs/policies?new=waiver">Write and approve the waiver</Link>, then come
          back and choose it here.
        </p>
      ) : null}
      <div className="rf-actions">
        <Button
          variant="secondary"
          busy={save.isProcessing}
          disabled={disabled || !mayManage || !changed}
          onClick={() => {
            save
              .submit({ path: { id: offeringId }, body: { policyKeys: values } })
              .then(() => setChosen(null))
              .catch(() => undefined);
          }}
        >
          Save required waivers
        </Button>
      </div>
      {!mayManage ? (
        <p className="caption">Changing the required waivers is not available to your role.</p>
      ) : null}
      {save.status === 'success' && !changed ? <p role="status">Required waivers saved.</p> : null}
      <CommandError error={save.error} onRetry={() => save.resend()} />
    </section>
  );
}

export interface OfferingFormProps {
  mode: 'create' | 'edit';
  programId: string;
  initial: Offering | null;
  busy: boolean;
  disabled: boolean;
  serverErrors: Record<string, string>;
  onCreate?: (body: CreateOfferingBody) => void;
  onUpdate?: (body: UpdateOfferingBody) => void;
}

export function OfferingForm({
  mode,
  programId,
  initial,
  busy,
  disabled,
  serverErrors,
  onCreate,
  onUpdate,
}: OfferingFormProps) {
  const { facilities, timeZoneOf } = useFacilities();
  const staff = initial?.staff ?? null;
  const [name, setName] = useState(initial?.name ?? '');
  const [description, setDescription] = useState(initial?.description ?? '');
  const [kind, setKind] = useState<OfferingKind | ''>(initial?.kind ?? '');
  const [facilityId, setFacilityId] = useState(initial?.facilityId ?? '');
  // A new offering starts at the facility the viewer works at (the one chosen in the header, else
  // the only one in scope), so its times read in that facility's zone from the first field, never
  // "UTC" (walkthrough issue 13). The person can still choose another.
  const operating = useOperatingFacility().facilityId;
  const onlyFacility = facilities.length === 1 ? (facilities[0]?.id ?? null) : null;
  const preset = mode === 'create' ? (operating ?? onlyFacility) : null;
  useEffect(() => {
    if (preset) setFacilityId((current) => current || preset);
  }, [preset]);
  const [activityType, setActivityType] = useState(initial?.activityType ?? '');
  const [format, setFormat] = useState(initial?.format ?? '');
  const [locationLabel, setLocationLabel] = useState(initial?.locationLabel ?? '');
  const [startsOn, setStartsOn] = useState(initial?.startsOn ?? '');
  const [endsOn, setEndsOn] = useState(initial?.endsOn ?? '');
  const zone = timeZoneOf(facilityId);
  const [opensAt, setOpensAt] = useState(instantToLocal(initial?.registrationOpensAt, zone));
  const [closesAt, setClosesAt] = useState(instantToLocal(initial?.registrationClosesAt, zone));
  const [referenceDate, setReferenceDate] = useState(staff?.eligibilityReferenceDate ?? '');
  const [eligibilityPolicy, setEligibilityPolicy] = useState(
    initial?.eligibilityPolicyVersionId ?? '',
  );
  const [cancellationPolicy, setCancellationPolicy] = useState(
    initial?.cancellationPolicyVersionId ?? '',
  );
  const [forms, setForms] = useState<string[]>(initial?.requiredFormPolicyVersionIds ?? []);
  const [entitlement, setEntitlement] = useState(initial?.entitlementDefinitionId ?? '');
  const [manager, setManager] = useState(staff?.responsibleManagerPersonId ?? '');
  const [units, setUnits] = useState<UnitRow[]>(toRows(staff?.capacityUnits ?? []));
  const [local, setLocal] = useState<Record<string, string>>({});

  const eligibility = usePolicyOptions('eligibility');
  const cancellation = usePolicyOptions('cancellation');
  const formPolicies = usePolicyOptions('form');
  const entitlements = useApiQuery({ path: '/entitlement-definitions', staleTime: 60_000 });
  const entitlementOptions = (entitlements.data ?? [])
    .filter((e) => e.status === 'active' || e.id === entitlement)
    .map((e) => ({ value: e.id, label: e.name }));

  const directory = useApiQuery({
    path: '/staff-directory',
    request: { query: { limit: 200, ...(facilityId ? { facilityId } : {}) } },
    staleTime: 60_000,
  });
  const staffOptions = (directory.data?.items ?? []).map((e) => ({
    value: e.personId,
    label: `${e.displayName} (${e.roles.map((r) => r.replaceAll('_', ' ')).join(', ')})`,
  }));
  const listed = staffOptions.some((o) => o.value === manager.trim());

  const err = (key: string) => local[key] ?? serverErrors[key] ?? null;
  const zoneLabel = zone ? `facility time, ${zone}` : "the facility's time, once it is chosen";

  const updateUnit = (index: number, patch: Partial<UnitRow>) =>
    setUnits((rows) => rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));

  const submit = () => {
    const errors: Record<string, string> = {};
    if (name.trim() === '') errors.name = 'Enter a name.';
    if (mode === 'create' && kind === '') errors.kind = 'Choose the kind of offering.';
    if (mode === 'create' && facilityId === '') errors.facilityId = 'Choose the facility.';
    if (startsOn === '') errors.startsOn = 'Enter the first date.';
    if (endsOn === '') errors.endsOn = 'Enter the last date.';
    if (startsOn && endsOn && startsOn > endsOn)
      errors.endsOn = 'The last date is before the first.';
    const opens = opensAt ? localToInstant(opensAt, zone) : null;
    const closes = closesAt ? localToInstant(closesAt, zone) : null;
    if (opensAt && !opens) errors.registrationOpensAt = 'Enter a date and time.';
    if (closesAt && !closes) errors.registrationClosesAt = 'Enter a date and time.';
    if (opens && closes && opens >= closes) {
      errors.registrationClosesAt = 'Registration must open before it closes.';
    }
    const capacityUnits: CapacityUnit[] = [];
    units.forEach((row, i) => {
      const limit = optionalInt(row.limit);
      const groupSize = optionalInt(row.groupSize);
      const ratio = optionalInt(row.participantsPerStaff);
      if (row.unit === '') errors[`capacityUnits.${i}.unit`] = 'Choose the unit.';
      if (limit === undefined || Number.isNaN(limit)) {
        errors[`capacityUnits.${i}.limit`] = 'Enter the limit as a whole number.';
      }
      if (Number.isNaN(groupSize)) errors[`capacityUnits.${i}.groupSize`] = 'Whole number.';
      if (Number.isNaN(ratio)) errors[`capacityUnits.${i}.participantsPerStaff`] = 'Whole number.';
      if (row.unit !== '' && limit !== undefined && !Number.isNaN(limit)) {
        capacityUnits.push({
          unit: row.unit,
          limit,
          ...(groupSize !== undefined && !Number.isNaN(groupSize) ? { groupSize } : {}),
          ...(ratio !== undefined && !Number.isNaN(ratio)
            ? { staffingRatio: { participantsPerStaff: ratio } }
            : {}),
        });
      }
    });
    if (new Set(units.map((u) => u.unit)).size !== units.length) {
      errors.capacityUnits = 'Each capacity unit may appear once.';
    }
    setLocal(errors);
    if (Object.keys(errors).length > 0) return;
    const text = (value: string) => value.trim();
    if (mode === 'create' && onCreate) {
      onCreate({
        programId,
        name: text(name),
        kind: kind as OfferingKind,
        facilityId,
        startsOn,
        endsOn,
        capacityUnits,
        requiredFormPolicyVersionIds: forms,
        location: text(locationLabel) ? { label: text(locationLabel) } : {},
        ...(text(description) ? { description: text(description) } : {}),
        ...(text(activityType) ? { activityType: text(activityType) } : {}),
        ...(text(format) ? { format: text(format) } : {}),
        ...(opens ? { registrationOpensAt: opens } : {}),
        ...(closes ? { registrationClosesAt: closes } : {}),
        ...(referenceDate ? { eligibilityReferenceDate: referenceDate } : {}),
        ...(eligibilityPolicy ? { eligibilityPolicyVersionId: eligibilityPolicy } : {}),
        ...(cancellationPolicy ? { cancellationPolicyVersionId: cancellationPolicy } : {}),
        ...(entitlement ? { entitlementDefinitionId: entitlement } : {}),
        ...(text(manager) ? { responsibleManagerPersonId: text(manager) } : {}),
      });
    }
    if (mode === 'edit' && onUpdate && staff) {
      onUpdate({
        expectedRevision: staff.revision,
        name: text(name),
        description: text(description) || null,
        ...(text(activityType) ? { activityType: text(activityType) } : {}),
        format: text(format) || null,
        location: { ...staff.location, label: text(locationLabel) || undefined },
        startsOn,
        endsOn,
        registrationOpensAt: opens,
        registrationClosesAt: closes,
        eligibilityReferenceDate: referenceDate || null,
        eligibilityPolicyVersionId: eligibilityPolicy || null,
        cancellationPolicyVersionId: cancellationPolicy || null,
        requiredFormPolicyVersionIds: forms,
        entitlementDefinitionId: entitlement || null,
        responsibleManagerPersonId: text(manager) || null,
        capacityUnits,
      });
    }
  };

  return (
    <form
      noValidate
      aria-label={mode === 'create' ? 'New offering' : 'Offering configuration'}
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <fieldset className="rf-fieldset">
        <legend>Description</legend>
        <div className="rf-grid">
          <TextField
            label="Offering name"
            required
            value={name}
            onChange={setName}
            error={err('name')}
          />
          {mode === 'create' ? (
            <SelectField
              label="Kind"
              required
              value={kind}
              placeholder="Choose a kind"
              onChange={(v) => setKind(v as OfferingKind | '')}
              options={Object.entries(OFFERING_KIND).map(([value, label]) => ({ value, label }))}
              error={err('kind')}
            />
          ) : (
            <TextField
              label="Kind"
              value={OFFERING_KIND[initial?.kind ?? 'season']}
              onChange={() => undefined}
              disabled
            />
          )}
          {mode === 'create' && facilities.length > 0 ? (
            <SelectField
              label="Facility"
              required
              value={facilityId}
              placeholder="Choose a facility"
              onChange={setFacilityId}
              options={facilities.map((f) => ({ value: f.id, label: f.name }))}
              error={err('facilityId')}
            />
          ) : mode === 'edit' ? (
            // The facility of a saved offering is fixed: its name, never its reference.
            <TextField
              label="Facility"
              disabled
              value={
                facilities.find((f) => f.id === facilityId)?.name ?? 'This offering’s facility'
              }
              onChange={() => undefined}
            />
          ) : (
            <TextField
              label="Facility reference"
              required
              hint={
                mode === 'create'
                  ? 'No facility list is available to you; enter its reference.'
                  : undefined
              }
              value={facilityId}
              onChange={setFacilityId}
              error={err('facilityId')}
            />
          )}
          <TextField
            label="Activity type"
            hint="Leave empty to use the program's."
            value={activityType}
            onChange={setActivityType}
            error={err('activityType')}
          />
          <TextField label="Format" value={format} onChange={setFormat} error={err('format')} />
          <TextField
            label="Location"
            value={locationLabel}
            onChange={setLocationLabel}
            error={err('location')}
          />
        </div>
        <TextArea
          label="Offering description"
          value={description}
          onChange={setDescription}
          error={err('description')}
        />
      </fieldset>

      <fieldset className="rf-fieldset">
        <legend>Dates and registration window</legend>
        <div className="rf-grid">
          <TextField
            label="First date"
            type="date"
            required
            value={startsOn}
            onChange={setStartsOn}
            error={err('startsOn')}
          />
          <TextField
            label="Last date"
            type="date"
            required
            value={endsOn}
            onChange={setEndsOn}
            error={err('endsOn')}
          />
          <TextField
            label={`Registration opens (${zoneLabel})`}
            type="datetime-local"
            value={opensAt}
            onChange={setOpensAt}
            error={err('registrationOpensAt')}
          />
          <TextField
            label={`Registration closes (${zoneLabel})`}
            type="datetime-local"
            value={closesAt}
            onChange={setClosesAt}
            error={err('registrationClosesAt')}
          />
        </div>
      </fieldset>

      <fieldset className="rf-fieldset">
        <legend>Eligibility, entitlement, forms and policies</legend>
        <div className="rf-grid">
          <SelectField
            label="Eligibility policy (approved versions)"
            value={eligibilityPolicy}
            placeholder={eligibility.unavailable ? 'Policies not available' : 'None'}
            options={eligibility.options}
            onChange={setEligibilityPolicy}
            error={err('eligibilityPolicyVersionId')}
          />
          <TextField
            label="Eligibility reference date"
            type="date"
            hint="Ages are evaluated on this date. Leave empty for the first date."
            value={referenceDate}
            onChange={setReferenceDate}
            error={err('eligibilityReferenceDate')}
          />
          <SelectField
            label="Participation entitlement"
            value={entitlement}
            placeholder={entitlements.error ? 'Entitlements not available' : 'None'}
            options={entitlementOptions}
            onChange={setEntitlement}
            error={err('entitlementDefinitionId')}
          />
          <SelectField
            label="Cancellation policy (approved versions)"
            value={cancellationPolicy}
            placeholder={cancellation.unavailable ? 'Policies not available' : 'None'}
            options={cancellation.options}
            onChange={setCancellationPolicy}
            error={err('cancellationPolicyVersionId')}
          />
          {directory.data ? (
            <SelectField
              label="Responsible manager (staff directory)"
              value={listed ? manager.trim() : ''}
              placeholder={staffOptions.length === 0 ? 'No staff listed' : 'Not chosen'}
              options={staffOptions}
              onChange={setManager}
              hint={
                directory.data.nextCursor
                  ? 'More staff exist than are listed: enter a reference below for anyone else.'
                  : undefined
              }
            />
          ) : null}
          {/* The chosen staff member reads by name above; the reference field is only for someone
              the directory does not list (walkthrough wording: no reference shown for a choice). */}
          {listed && manager.trim() ? (
            err('responsibleManagerPersonId') ? (
              <p className="rf-error">{err('responsibleManagerPersonId')}</p>
            ) : null
          ) : (
            <TextField
              label="Responsible manager (person reference)"
              hint={
                directory.error
                  ? 'The staff directory is not available to you; enter the person reference.'
                  : 'For someone the staff directory does not list: paste their person reference.'
              }
              value={manager}
              onChange={setManager}
              error={err('responsibleManagerPersonId')}
            />
          )}
        </div>
        <SetupLinks
          noEligibility={eligibility.known && eligibility.options.length === 0}
          noCancellation={cancellation.known && cancellation.options.length === 0}
          noEntitlement={entitlements.data !== undefined && entitlementOptions.length === 0}
        />
        <CheckboxGroup
          legend="Required forms (approved versions)"
          hint={formPolicies.unavailable ? 'Form policies are not available to you.' : undefined}
          options={formPolicies.options}
          values={forms}
          onChange={setForms}
        />
      </fieldset>

      <fieldset className="rf-fieldset">
        <legend>Capacity units</legend>
        <p className="caption">
          How many can register: choose Offering seats for a class or term program, Camp-group
          places for a camp and Team entries for a league. Registrations and places held in a
          checkout both count. Group size and the staffing ratio limit what commercial capacity can
          sell. Approved youth values are pending a decision (owner: {PENDING.youthStaffing.owner});
          nothing is preset.
        </p>
        {err('capacityUnits') ? <p className="rf-error">{err('capacityUnits')}</p> : null}
        <ul className="list" aria-label="Capacity units">
          {units.map((row, i) => (
            <li key={i}>
              <div className="rf-grid">
                <SelectField
                  label={`Unit ${i + 1}`}
                  value={row.unit}
                  placeholder="Choose a unit"
                  options={Object.entries(CAPACITY_UNIT).map(([value, label]) => ({
                    value,
                    label,
                  }))}
                  onChange={(v) => updateUnit(i, { unit: v as CapacityUnitKind | '' })}
                  error={err(`capacityUnits.${i}.unit`)}
                />
                <TextField
                  label={`Unit ${i + 1} limit`}
                  inputMode="numeric"
                  value={row.limit}
                  onChange={(v) => updateUnit(i, { limit: v })}
                  error={err(`capacityUnits.${i}.limit`)}
                />
                <TextField
                  label={`Unit ${i + 1} group size`}
                  inputMode="numeric"
                  value={row.groupSize}
                  onChange={(v) => updateUnit(i, { groupSize: v })}
                  error={err(`capacityUnits.${i}.groupSize`)}
                />
                <TextField
                  label={`Unit ${i + 1} participants per staff member`}
                  inputMode="numeric"
                  value={row.participantsPerStaff}
                  onChange={(v) => updateUnit(i, { participantsPerStaff: v })}
                  error={err(`capacityUnits.${i}.participantsPerStaff`)}
                />
              </div>
              <Button
                variant="secondary"
                aria-label={`Remove capacity unit ${i + 1}`}
                onClick={() => setUnits((rows) => rows.filter((_, j) => j !== i))}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
        <Button
          variant="secondary"
          disabled={units.length >= 6}
          onClick={() =>
            setUnits((rows) => [
              ...rows,
              { unit: '', limit: '', groupSize: '', participantsPerStaff: '' },
            ])
          }
        >
          Add a capacity unit
        </Button>
      </fieldset>

      <div className="rf-actions">
        <Button type="submit" busy={busy} disabled={disabled}>
          {mode === 'create' ? 'Create draft offering' : 'Save offering'}
        </Button>
      </div>
    </form>
  );
}
