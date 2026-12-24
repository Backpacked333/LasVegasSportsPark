/**
 * Development builds only (see ./index.ts): the fake payment provider's scenario tokens
 * (apps/api/src/modules/finance/providers/fake-payment.provider.ts). Never a card number.
 */
import { SelectField } from '../../../ui/FormFields';
import type { CardMethodPickerProps } from './index';

const METHODS = [
  { value: 'pm_fake_visa', label: 'Test card: payment succeeds' },
  { value: 'pm_fake_processing', label: 'Test card: still processing, outcome later' },
  { value: 'pm_fake_timeout', label: 'Test card: times out after the money was taken' },
  { value: 'pm_fake_decline', label: 'Test card: declined' },
  { value: 'pm_fake_unreachable', label: 'Test card: payment service unreachable' },
] as const;

export function DevCardMethodPickerView({ value, onChange, disabled }: CardMethodPickerProps) {
  return (
    <SelectField
      label="Test card outcome"
      hint="Demo and test builds only: choose how the test payment turns out. No card details are entered."
      required
      disabled={disabled}
      value={value}
      onChange={onChange}
      placeholder="Choose an outcome"
      options={METHODS}
    />
  );
}
