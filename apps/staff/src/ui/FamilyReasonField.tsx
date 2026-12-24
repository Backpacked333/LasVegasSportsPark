import type { Schema } from '@sportspark/api-client';
import { SelectField } from './FormFields';

export type FamilyReason = Schema<'FamilyReason'>;

/** The closed list of what families may read about a cancellation (§4.14), with their words. */
export const FAMILY_REASONS: readonly { value: FamilyReason; label: string; words: string }[] = [
  { value: 'weather', label: 'Weather', words: 'Bad weather.' },
  { value: 'field_closed', label: 'Field closed', words: 'The field is closed.' },
  { value: 'no_coach', label: 'No coach available', words: 'No coach is available.' },
  { value: 'too_few_players', label: 'Too few players', words: 'There are too few players.' },
  { value: 'other', label: 'Other (nothing is said about why)', words: '' },
];

/** `label` names who reads it; `hint` says what they never read, or read instead. */
export function FamilyReasonField({
  label,
  hint,
  value,
  onChange,
}: {
  label: string;
  hint: string;
  value: FamilyReason | '';
  onChange: (value: FamilyReason | '') => void;
}) {
  return (
    <SelectField
      label={label}
      hint={hint}
      value={value}
      onChange={(next) => onChange(next as FamilyReason | '')}
      options={FAMILY_REASONS}
      placeholder="Nothing chosen"
    />
  );
}
