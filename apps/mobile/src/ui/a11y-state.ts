/**
 * The state of a control for assistive technology on every platform (SPK-UX-009; tour issue 13).
 * React Native reads `accessibilityState`; React Native for Web, which the browser preview runs
 * on, ignores it and reads the `aria-*` props instead, so a radio, tab or switch drawn only with
 * `accessibilityState` reached the browser with no checked or selected state at all. Spread the
 * result on the pressable: both are set, with the same values.
 */
import type { AccessibilityState } from 'react-native';

export interface A11yStateProps {
  accessibilityState: AccessibilityState;
  'aria-checked'?: boolean | 'mixed';
  'aria-selected'?: boolean;
  'aria-disabled'?: boolean;
  'aria-busy'?: boolean;
  'aria-expanded'?: boolean;
}

export function a11yState(state: AccessibilityState): A11yStateProps {
  const props: A11yStateProps = { accessibilityState: state };
  if (state.checked !== undefined) props['aria-checked'] = state.checked;
  if (state.selected !== undefined) props['aria-selected'] = state.selected;
  if (state.disabled !== undefined) props['aria-disabled'] = state.disabled;
  if (state.busy !== undefined) props['aria-busy'] = state.busy;
  if (state.expanded !== undefined) props['aria-expanded'] = state.expanded;
  return props;
}
