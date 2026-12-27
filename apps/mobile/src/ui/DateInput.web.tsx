/**
 * The browser's own date field (SPK-UX-009, WCAG 2.1.1 and 3.3.2; Metro picks this file on the web
 * only). It shows month, day and year in the order of the person's own settings, takes them from
 * the keyboard, and opens the calendar or the wheels of the device.
 */
import * as ReactNative from 'react-native';
import type { ChangeEvent, FocusEvent, ReactElement } from 'react';
import type { DateInputProps } from './DateInput';

/** What React Native for Web makes its own fields with; the phone's types do not name it. */
const { unstable_createElement: createElement } = ReactNative as unknown as {
  unstable_createElement: (tag: string, props: Record<string, unknown>) => ReactElement;
};

export function DateInput({
  value,
  onChange,
  onFocus,
  onLeave,
  minimum,
  maximum,
  disabled,
  invalid,
  required,
  label,
  description,
  dark,
  style,
  testID,
}: DateInputProps) {
  return createElement('input', {
    type: 'date',
    value,
    min: minimum,
    max: maximum,
    disabled,
    onChange: (event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value),
    onFocus,
    onBlur: (event: FocusEvent<HTMLInputElement>) => onLeave(event.target.validity.badInput),
    'aria-label': label,
    'aria-description': description,
    'aria-invalid': invalid,
    'aria-required': required,
    // The calendar button and the wheels follow the theme; Safari centres the date without the rest.
    style: [
      style,
      {
        borderStyle: 'solid',
        boxSizing: 'border-box',
        colorScheme: dark ? 'dark' : 'light',
        margin: 0,
        textAlign: 'left',
        width: '100%',
      },
    ],
    testID,
  });
}
