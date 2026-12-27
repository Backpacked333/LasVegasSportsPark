/**
 * The five primary destinations as native tabs (SPK-UX-002; labels Home, Explore, Calendar, Teams
 * and You are PA-11, **Proposed**). Tab labels are always shown; the icon is decorative and hidden
 * from screen readers, and each tab button has a full accessible name (SPK-UX-009). The selected
 * tab is marked by a floodlight pill behind its icon and by its label colour, and screen readers
 * hear it as selected. Changing tab plays the selection haptic (ADR-008); the new destination on
 * screen is the feedback a haptic never replaces.
 *
 * Each destination draws its own large title (`AppHeader`, a header for screen readers) with the
 * header actions beside it (`HeaderActions`: the cart while one is in progress, the facility pass,
 * the inbox). Home shows no title, because its greeting opens the page (SCR-C-03), but keeps the
 * actions. Header, bar, labels and pill follow the theme in use (classic or Legends mode).
 *
 * Where the device offers glass (`useGlassMode`: iOS), the bar floats over the page as one glass
 * surface and the content scrolls beneath it; screens leave room for it through
 * `BottomBarInsetContext`. Everywhere else the bar is the solid bar in the layout it always was.
 */
import { Tabs } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AppHeader } from '../ui/AppHeader';
import { GlassSurface, useGlassMode } from '../ui/GlassSurface';
import { Icon } from '../ui/Icon';
import { MissingPartBoundary } from '../ui/MissingPart';
import { useHaptics } from '../ui/PressableScale';
import { BottomBarInsetContext } from '../ui/Screen';
import { fonts, layout, makeStyles, radius, spacing, useTheme } from '../ui/theme';
import { useTodoCount } from '../features/home/todo';
import { DESTINATIONS } from './destinations';
import { HeaderActions } from './HeaderActions';

/**
 * The top of a destination: its large title and the header actions, below the status bar. Without
 * a title (Home) only the actions, on the right.
 */
export function TabHeader({ title }: { title?: string }) {
  const styles = useStyles();
  const insets = useSafeAreaInsets();
  // Home (no title) draws its own greeting with the actions beside it (handoff 1b): only the
  // status bar inset here.
  return (
    <View style={[styles.header, { paddingTop: insets.top }]}>
      {title ? <AppHeader title={title} actions={<HeaderActions />} /> : null}
    </View>
  );
}

/** The Home tab's badge: the To do count, hidden at 0, "9+" above 9 (handoff Shell row 2). */
export function todoBadge(count: number): string | undefined {
  if (count <= 0) return undefined;
  return count > 9 ? '9+' : String(count);
}

function useHomeBadge(): string | undefined {
  return todoBadge(useTodoCount());
}

/**
 * Height of the tab row itself, without the home-indicator inset below it: the item's own 5 pt
 * padding above and below, the 30 pt icon pill, 2 pt and a 15 pt label line (room for descenders
 * such as the "p" of "Explore"), plus the bar's top border, with a little to spare.
 */
export const TAB_ROW_HEIGHT = 60;

export function TabsNavigator() {
  const { colors } = useTheme();
  const styles = useStyles();
  const floating = useGlassMode() !== 'solid';
  const insets = useSafeAreaInsets();
  const haptics = useHaptics();
  const homeBadge = useHomeBadge();
  return (
    <BottomBarInsetContext.Provider value={floating ? TAB_ROW_HEIGHT + insets.bottom : 0}>
      <Tabs
        screenLayout={({ children }) => <MissingPartBoundary>{children}</MissingPartBoundary>}
        // A press on another tab than the one shown: the selection tick (ADR-008).
        screenListeners={({ navigation }) => ({
          tabPress: () => {
            if (!navigation.isFocused()) haptics.selection();
          },
        })}
        screenOptions={{
          tabBarActiveTintColor: colors.tabActive,
          tabBarInactiveTintColor: colors.textMuted,
          tabBarShowLabel: true,
          tabBarStyle: [
            styles.tabBar,
            { height: TAB_ROW_HEIGHT + insets.bottom, paddingBottom: insets.bottom },
            floating ? styles.tabBarFloating : null,
          ],
          ...(floating
            ? {
                tabBarBackground: () => (
                  <GlassSurface style={StyleSheet.absoluteFill} testID="tab-bar-glass" />
                ),
              }
            : {}),
          tabBarLabelStyle: styles.tabLabel,
          sceneStyle: { backgroundColor: colors.page },
        }}
      >
        {DESTINATIONS.map((d) => (
          <Tabs.Screen
            key={d.name}
            name={d.name}
            options={{
              title: d.title,
              header: () => <TabHeader title={d.name === 'index' ? undefined : d.title} />,
              tabBarAccessibilityLabel:
                d.name === 'index' && homeBadge
                  ? `${d.accessibilityLabel}, ${homeBadge} to do`
                  : d.accessibilityLabel,
              tabBarButtonTestID: `tab-${d.name}`,
              ...(d.name === 'index'
                ? {
                    tabBarBadge: homeBadge,
                    tabBarBadgeStyle: {
                      backgroundColor: colors.countBadge,
                      color: colors.onCountBadge,
                      ...fonts.semibold,
                      fontSize: 11,
                    },
                  }
                : {}),
              tabBarIcon: ({ color, focused }) => (
                <View style={[styles.iconPill, focused && styles.iconPillOn]}>
                  <Icon name={d.icon} size={23} color={focused ? colors.onFloodlight : color} />
                </View>
              ),
            }}
          />
        ))}
      </Tabs>
    </BottomBarInsetContext.Provider>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  header: { backgroundColor: colors.page },
  actionsOnly: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    paddingHorizontal: layout.gutter,
    paddingTop: spacing.sm,
  },
  tabBar: {
    backgroundColor: colors.background,
    borderTopColor: colors.border,
    borderTopWidth: 1,
  },
  // The glass draws the bar: no fill of its own, and a hairline the glass keeps visible.
  tabBarFloating: {
    position: 'absolute',
    backgroundColor: 'transparent',
    borderTopWidth: StyleSheet.hairlineWidth,
    elevation: 0,
  },
  // An explicit line height, so the label's descenders are never cut at the bottom of the bar.
  tabLabel: { ...fonts.bold, fontSize: 11, lineHeight: 15, marginTop: 2 },
  iconPill: {
    width: 56,
    height: 30,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconPillOn: { backgroundColor: colors.floodlight },
}));
