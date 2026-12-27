/**
 * Tour issue 13 (SPK-UX-009): a control's state reaches assistive technology on the web too, where
 * React Native for Web reads `aria-*` props and ignores `accessibilityState`.
 */
import { a11yState } from '../a11y-state';

describe('a11yState', () => {
  it('sets the aria props beside accessibilityState, with the same values', () => {
    expect(a11yState({ checked: true, disabled: false })).toEqual({
      accessibilityState: { checked: true, disabled: false },
      'aria-checked': true,
      'aria-disabled': false,
    });
    expect(a11yState({ selected: false, busy: true, expanded: true })).toEqual({
      accessibilityState: { selected: false, busy: true, expanded: true },
      'aria-selected': false,
      'aria-busy': true,
      'aria-expanded': true,
    });
  });

  it('leaves out what the state does not say', () => {
    expect(a11yState({})).toEqual({ accessibilityState: {} });
  });
});
