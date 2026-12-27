/** `sheet-native.tsx` in a browser: no draggable sheet, no gesture root; `Sheet` uses its modal. */
import type { ReactNode } from 'react';
import { View } from 'react-native';
import type { NativeSheetProps } from './sheet-native';

export function useNativeSheets(): boolean {
  return false;
}

export function GestureRoot({ children }: { children: ReactNode }) {
  return <View style={{ flex: 1 }}>{children}</View>;
}

export function NativeSheets({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

export function NativeSheet(_props: NativeSheetProps): ReactNode {
  return null;
}
