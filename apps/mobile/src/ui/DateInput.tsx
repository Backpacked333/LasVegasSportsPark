/** `DateInput.web.tsx` outside a browser: the system's date picker is used there (`DateField`). */
import type { ReactNode } from 'react';
import type { StyleProp, TextStyle } from 'react-native';

export interface DateInputProps {
  /** `YYYY-MM-DD`, or empty. */
  value: string;
  /** A whole date, or empty while it is unfinished. */
  onChange: (value: string) => void;
  onFocus: () => void;
  /** The field lost the focus; `unfinished` when only a part of a date is in it. */
  onLeave: (unfinished: boolean) => void;
  minimum?: string;
  maximum?: string;
  disabled: boolean;
  invalid: boolean;
  required?: boolean;
  label: string;
  description?: string;
  dark: boolean;
  style: StyleProp<TextStyle>;
  testID?: string;
}

export function DateInput(_props: DateInputProps): ReactNode {
  return null;
}
