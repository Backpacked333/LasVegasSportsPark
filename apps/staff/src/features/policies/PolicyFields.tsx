/** The fields of a policy draft, by kind (`content.ts`). Presentational: the screen owns the draft. */
import { STAFF_ROLES, roleLabel } from '../insight-admin/labels';
import { useDefaultCurrency } from '../registration-finance/currency';
import {
  CheckboxField,
  CheckboxGroup,
  SelectField,
  TextArea,
  TextField,
} from '../registration-finance/fields';
import type { PolicyDraft, PolicyKind, StaffRole } from './content';

const ROUNDING = [
  { value: 'half_up', label: 'To the nearest cent, half a cent up' },
  { value: 'half_even', label: 'To the nearest cent, half a cent to the even one' },
  { value: 'down', label: 'Always down' },
] as const;

export function PolicyFields({
  kind,
  draft,
  errors,
  onChange,
}: {
  kind: PolicyKind;
  draft: PolicyDraft;
  errors: Record<string, string>;
  onChange: (patch: Partial<PolicyDraft>) => void;
}) {
  const defaultCurrency = useDefaultCurrency();
  const err = (key: string, path?: string) =>
    errors[key] ?? (path ? errors[`content.${path}`] : undefined) ?? null;
  const name = (
    <TextField
      label="Name"
      hint="Staff choose it by this name. People who accept it see it too."
      required
      value={draft.title}
      onChange={(title) => onChange({ title })}
      error={err('title')}
    />
  );
  const wording = (label: string, hint: string) => (
    <TextArea
      label={label}
      hint={hint}
      required
      value={draft.text}
      onChange={(text) => onChange({ text })}
      error={err('text', 'text')}
    />
  );
  switch (kind) {
    case 'eligibility':
      return (
        <>
          {name}
          {wording('Who may register', 'Families read this when they choose the program.')}
          <div className="rf-grid">
            <TextField
              label="Youngest age"
              hint="Leave both ages empty to use the program's own age band."
              inputMode="numeric"
              value={draft.minAge}
              onChange={(minAge) => onChange({ minAge })}
              error={err('minAge', 'minAgeYears')}
            />
            <TextField
              label="Oldest age"
              inputMode="numeric"
              value={draft.maxAge}
              onChange={(maxAge) => onChange({ maxAge })}
              error={err('maxAge', 'maxAgeYears')}
            />
            <SelectField
              label="Participants"
              placeholder="Adults and children"
              value={draft.participants}
              onChange={(v) => onChange({ participants: v as PolicyDraft['participants'] })}
              options={[
                { value: 'child', label: 'Children only' },
                { value: 'adult', label: 'Adults only' },
              ]}
            />
          </div>
          <CheckboxField
            label="Staff approve each registration before a place is offered"
            checked={draft.requiresApproval}
            onChange={(requiresApproval) => onChange({ requiresApproval })}
          />
        </>
      );
    case 'cancellation':
      return (
        <>
          {name}
          {wording(
            'Cancellation terms',
            'Families read this before they pay and when they cancel.',
          )}
          <div className="rf-grid">
            <SelectField
              label="When a family cancels"
              value={draft.returns}
              onChange={(v) => onChange({ returns: v as PolicyDraft['returns'] })}
              options={[
                { value: 'refund', label: 'Refund a share of the price' },
                { value: 'credit', label: 'Give a share of the price as credit' },
                { value: 'review', label: 'Finance decides each time' },
              ]}
            />
            {draft.returns === 'review' ? null : (
              <TextField
                label="Share of the price, in percent"
                hint="100 is the full price, 0 is nothing."
                required
                inputMode="decimal"
                value={draft.percent}
                onChange={(percent) => onChange({ percent })}
                error={err('percent')}
              />
            )}
          </div>
        </>
      );
    case 'waiver':
      return (
        <>
          {name}
          {wording(
            'Waiver wording',
            'Paste the exact text your lawyer or insurer approved. People sign this text.',
          )}
          <div className="rf-grid">
            <SelectField
              label="When a waiver is missing or lapsed"
              value={draft.enforcement}
              onChange={(v) => onChange({ enforcement: v as PolicyDraft['enforcement'] })}
              options={[
                { value: 'warn', label: 'Warn staff and the family' },
                { value: 'block', label: 'Block registration and check-in' },
              ]}
            />
            <TextField
              label="Sign again after this many months"
              hint="Leave empty if a signature never lapses."
              inputMode="numeric"
              value={draft.renewMonths}
              onChange={(renewMonths) => onChange({ renewMonths })}
              error={err('renewMonths', 'renewal.renewEveryMonths')}
            />
          </div>
          <CheckboxField
            label="Everyone signs again when the wording changes"
            checked={draft.reacceptOnNewVersion}
            onChange={(reacceptOnNewVersion) => onChange({ reacceptOnNewVersion })}
          />
          {draft.enforcement === 'block' ? (
            <CheckboxGroup
              legend="Staff who may let someone in without one"
              hint="Each time is recorded with a reason. Choose none if nobody may."
              options={STAFF_ROLES.map((role) => ({ value: role, label: roleLabel(role) }))}
              values={draft.overrideRoles}
              onChange={(roles) => onChange({ overrideRoles: roles as StaffRole[] })}
            />
          ) : null}
        </>
      );
    case 'form':
      return (
        <>
          {name}
          {wording('Text to accept', 'For example a code of conduct or a photo permission.')}
        </>
      );
    case 'refund':
      return (
        <>
          {name}
          {wording('Rule in words', 'For staff and for the record.')}
          <SelectField
            label="When a payment went through but the place is gone"
            value={draft.compensation}
            onChange={(v) => onChange({ compensation: v as PolicyDraft['compensation'] })}
            options={[
              { value: 'refund', label: 'Refund it' },
              { value: 'credit', label: 'Keep it as credit for the family' },
              { value: 'manual', label: 'Finance settles it by hand' },
            ]}
          />
        </>
      );
    case 'tax_fee':
      return (
        <>
          {name}
          <div className="rf-grid">
            <TextField
              label="Short code"
              hint="For example sales-tax."
              required
              value={draft.code}
              onChange={(code) => onChange({ code })}
              error={err('code', 'code')}
            />
            <TextField
              label="On the receipt"
              required
              value={draft.label}
              onChange={(label) => onChange({ label })}
              error={err('label', 'label')}
            />
            <SelectField
              label="Tax or fee"
              value={draft.chargeKind}
              onChange={(v) => onChange({ chargeKind: v as PolicyDraft['chargeKind'] })}
              options={[
                { value: 'tax', label: 'Tax' },
                { value: 'fee', label: 'Fee' },
              ]}
            />
            <SelectField
              label="Charged as"
              value={draft.chargeBasis}
              onChange={(v) =>
                onChange({
                  chargeBasis: v as PolicyDraft['chargeBasis'],
                  currency: draft.currency || defaultCurrency,
                })
              }
              options={[
                { value: 'rate', label: 'A percentage' },
                { value: 'amount', label: 'A fixed amount' },
              ]}
            />
            <TextField
              label={draft.chargeBasis === 'rate' ? 'Percentage' : 'Amount'}
              required
              inputMode="decimal"
              value={draft.chargeValue}
              onChange={(chargeValue) => onChange({ chargeValue })}
              error={err(
                'chargeValue',
                draft.chargeBasis === 'rate' ? 'rateBasisPoints' : 'amountMinor',
              )}
            />
            {draft.chargeBasis === 'amount' ? (
              <TextField
                label="Currency"
                required
                hint="Three letters, for example USD."
                value={draft.currency}
                onChange={(currency) => onChange({ currency })}
                error={err('currency', 'currency')}
              />
            ) : null}
            <SelectField
              label="Rounding"
              value={draft.rounding}
              onChange={(v) => onChange({ rounding: v as PolicyDraft['rounding'] })}
              options={ROUNDING}
            />
          </div>
        </>
      );
    default:
      return (
        <>
          {name}
          <TextArea
            label="Values (JSON)"
            hint="This kind has no form yet. Someone who knows its values writes them here; the system checks them."
            required
            value={draft.json}
            onChange={(json) => onChange({ json })}
            error={err('json', '')}
          />
        </>
      );
  }
}
