/**
 * Demo banner and tour card of the customer app in demo mode (development builds with appMode
 * `demo` only). Says the data is sample data, steps through the family tour and lets the presenter
 * end the demo.
 *
 * Tour issue 2: the bar sits below the app in the layout, not over it, so it never covers the tab
 * bar or a sticky footer (Continue, Pay, Register, Add to calendar): the screens end above it. It
 * folds to one short line ("Demo") and opens again; the tour card opens above the bar and hides
 * with "Hide tour".
 */
import { usePathname, useRouter } from 'expo-router';
import { Text, View } from 'react-native';
import { useApp } from '../providers/AppProviders';
import { Button } from '../ui/Button';
import { GlassSurface } from '../ui/GlassSurface';
import { continuousCorners, makeStyles, radius, spacing, type } from '../ui/theme';
import { resetDemoState, setDemoState, useDemoState } from './store';
import { FAMILY_TOUR } from './tour';

export function DemoOverlay() {
  const { services, session, signOut } = useApp();
  const router = useRouter();
  const pathname = usePathname();
  const demo = useDemoState();
  const styles = useStyles();
  if (services.config.appMode !== 'demo' || session.status !== 'signed_in') return null;

  const last = FAMILY_TOUR.length - 1;
  const index = Math.min(demo.step, last);
  const step = FAMILY_TOUR[index]!;
  const go = (next: number) => {
    const target = FAMILY_TOUR[next];
    if (!target) return;
    setDemoState({ step: next });
    router.navigate(target.path as never);
  };
  const end = async () => {
    resetDemoState();
    await signOut();
    router.replace('/sign-in');
  };

  if (demo.collapsed) {
    // Inside the same wrapper as the full bar, so the screenshot script hides either the same way.
    return (
      <View style={styles.wrap} pointerEvents="box-none">
        <View
          style={[styles.bar, styles.barCollapsed]}
          accessibilityLabel="Demo mode"
          testID="demo-bar"
        >
          <Text style={styles.barText}>Demo mode</Text>
          <Button
            label="Open"
            accessibilityLabel="Open the demo bar"
            variant="secondary"
            onPress={() => setDemoState({ collapsed: false })}
          />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.wrap} pointerEvents="box-none">
      {demo.open ? (
        <GlassSurface style={styles.card} testID="demo-tour">
          <Text style={styles.count}>
            Family tour · step {index + 1} of {FAMILY_TOUR.length}
          </Text>
          <Text style={styles.title} accessibilityRole="header">
            {step.title}
          </Text>
          <Text style={styles.text}>{step.body}</Text>
          {pathname !== step.path ? (
            <Button
              label="Open this screen"
              variant="secondary"
              onPress={() => router.navigate(step.path as never)}
            />
          ) : null}
          <View style={styles.row}>
            <Button
              label="Back"
              variant="secondary"
              disabled={index === 0}
              onPress={() => go(index - 1)}
            />
            {index < last ? (
              <Button label="Next" onPress={() => go(index + 1)} />
            ) : (
              <Button label="Finish tour" onPress={() => setDemoState({ open: false, step: 0 })} />
            )}
          </View>
        </GlassSurface>
      ) : null}
      <View style={styles.bar} accessibilityLabel="Demo mode" testID="demo-bar">
        <Text style={styles.barText}>Demo mode · sample data, nothing here is real</Text>
        <View style={styles.row}>
          <Button
            label="Fold"
            accessibilityLabel="Fold the demo bar"
            variant="secondary"
            onPress={() => setDemoState({ collapsed: true, open: false })}
          />
          <Button
            label={demo.open ? 'Hide tour' : 'Show tour'}
            variant="secondary"
            onPress={() => setDemoState({ open: !demo.open })}
          />
          <Button label="End demo" variant="secondary" onPress={() => void end()} />
        </View>
      </View>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  // In the layout below the app (never over the tab bar or a sticky footer).
  wrap: {
    padding: spacing.sm,
    backgroundColor: colors.page,
  },
  // The tour card opens above the bar, over the screen, until "Hide tour".
  card: {
    position: 'absolute',
    left: spacing.sm,
    right: spacing.sm,
    bottom: '100%',
    borderColor: colors.border,
    borderWidth: 1,
    borderRadius: radius.lg,
    ...continuousCorners,
    overflow: 'hidden',
    padding: spacing.lg,
    gap: spacing.sm,
  },
  count: { ...type.caption, color: colors.textMuted },
  title: { ...type.heading, color: colors.text },
  text: { ...type.body, color: colors.text },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm, justifyContent: 'flex-end' },
  bar: {
    backgroundColor: colors.surface,
    borderColor: colors.pending,
    borderWidth: 2,
    borderRadius: radius.md,
    ...continuousCorners,
    padding: spacing.sm,
    gap: spacing.sm,
  },
  barText: { ...type.caption, color: colors.text },
  barCollapsed: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 2,
  },
}));
