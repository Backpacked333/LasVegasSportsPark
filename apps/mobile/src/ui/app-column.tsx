/**
 * The phone layout on a tablet or a computer (section 3.5 of ADR-010's specification): in a browser
 * the whole app stands in one readable column, and what is measured by the screen's width is measured
 * by the column's. A phone, and the app on a tablet, are as they were.
 */
import type { ReactNode } from 'react';
import { Platform, StyleSheet, useWindowDimensions, View } from 'react-native';
import { useTheme } from './theme';

export const APP_COLUMN_WIDTH = 600;

/** The width the app has: the window's, or the column's where the window is wider. */
export function useAppWidth(): number {
  const { width } = useWindowDimensions();
  return Platform.OS === 'web' ? Math.min(width, APP_COLUMN_WIDTH) : width;
}

export function AppColumn({ children }: { children: ReactNode }) {
  const { colors } = useTheme();
  if (Platform.OS !== 'web') return children;
  return (
    <View style={[styles.around, { backgroundColor: colors.page }]}>
      <View style={styles.column} testID="app-column">
        {children}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  around: { flex: 1, alignItems: 'center' },
  // What a screen places at the edge of the window ends at the column's edge.
  column: { flex: 1, width: '100%', maxWidth: APP_COLUMN_WIDTH, overflow: 'hidden' },
});
