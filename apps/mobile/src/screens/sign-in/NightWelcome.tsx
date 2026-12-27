/**
 * The welcome page over night (handoff M 5a, SCR-C-01; ADR-008 visual system v2, **Proposed**):
 * the welcome picture to the top edge, the mark, the headline and the place, then whatever that
 * way of signing in needs. Shared by the code sign-in (`WelcomeFlow`) and the managed sign-in
 * (`ManagedSignInView`), so a family sees one welcome whichever is in the build.
 */
import { useRouter, type Href } from 'expo-router';
// The screen's navigation (expo-router's own copy of React Navigation); null outside a navigator.
import { NavigationContext } from 'expo-router/build/react-navigation/core/NavigationContext';
import { useContext, useEffect, type ReactNode } from 'react';
import { Platform, Pressable, useWindowDimensions, View } from 'react-native';
import { onboardingArtwork } from '../../artwork/manifest';
import { DOCUMENT_TITLES, openDocument } from '../../features/privacy/documents';
import { useDocuments } from '../../features/privacy/queries';
import {
  callFacility,
  emailFacility,
  useFacilityContact,
} from '../../features/support/facility-contact';
import { useApp } from '../../providers/AppProviders';
import { Artwork } from '../../ui/Artwork';
import { Icon } from '../../ui/Icon';
import { Text } from '../../ui/Text';
import { fonts, makeStyles, MIN_TOUCH_SIZE, radius, spacing, type, useTheme } from '../../ui/theme';

/**
 * M 5a draws the picture to the top edge with no title bar (a back arrow floats over it when there
 * is somewhere to go back to). With `welcome` false the step draws its own back, so no bar at all.
 */
export function useWelcomeHeader(welcome: boolean): void {
  const theme = useTheme();
  const navigation = useContext(NavigationContext);
  useEffect(() => {
    navigation?.setOptions(
      welcome
        ? {
            // No title at all: an empty one is still announced as a heading in a browser.
            title: '',
            headerTitle: () => null,
            headerShown: true,
            headerTransparent: true,
            headerStyle: { backgroundColor: 'transparent' },
            headerTintColor: theme.colors.onNight,
          }
        : { headerShown: false },
    );
  }, [navigation, welcome, theme.colors.onNight]);
}

export function NightWelcome({ children, testID }: { children: ReactNode; testID?: string }) {
  const styles = useNightStyles();
  const theme = useTheme();
  const { height } = useWindowDimensions();
  // A low window (a laptop, a page enlarged to 200%) shows the first control too (WCAG 1.4.4).
  const lowWindow = Platform.OS === 'web' ? { maxHeight: height * 0.4 } : null;
  return (
    <View style={styles.welcome} testID={testID}>
      {/* 6:5, so the first control is on the first screen of a 390×844 phone (M 5a). */}
      <Artwork
        source={onboardingArtwork.welcome}
        aspectRatio={6 / 5}
        rounded={false}
        style={lowWindow}
        testID="sign-in-art"
      />
      <View style={styles.welcomeBody}>
        <View style={styles.logo}>
          <Icon name="sports_soccer" size={28} color={theme.colors.onFloodlight} />
        </View>
        <Text style={styles.headline} accessibilityRole="header">
          Every game, class and camp for your family.
        </Text>
        <Text style={styles.place}>Sportspark Las Vegas</Text>
        {children}
        <NightContact />
        <NightDocuments />
      </View>
    </View>
  );
}

export function FloodlightButton({
  label,
  busyLabel,
  onPress,
  disabled,
  busy,
  accessibilityHint,
  testID,
}: {
  label: string;
  /** What the button shows while it works ("Sending…"). */
  busyLabel: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  accessibilityHint?: string;
  testID?: string;
}) {
  const styles = useNightStyles();
  return (
    <Pressable
      onPress={onPress}
      disabled={disabled || busy}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityHint={accessibilityHint}
      accessibilityState={{ disabled: !!disabled, busy: !!busy }}
      style={({ pressed }) => [
        styles.flood,
        disabled ? styles.floodDisabled : null,
        pressed ? styles.pressed : null,
      ]}
      testID={testID}
    >
      <Text style={[styles.floodText, disabled ? styles.floodTextDisabled : null]}>
        {busy ? busyLabel : label}
      </Text>
    </Pressable>
  );
}

/** A quiet way on, under the main button. */
export function NightLink({
  label,
  onPress,
  accessibilityHint,
  testID,
}: {
  label: string;
  onPress: () => void;
  accessibilityHint?: string;
  testID?: string;
}) {
  const styles = useNightStyles();
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityHint={accessibilityHint}
      style={styles.link}
      testID={testID}
    >
      <Text style={[styles.linkText, styles.center]}>{label}</Text>
    </Pressable>
  );
}

/**
 * Explore, today's schedule and the standings need no sign-in where the organization is known
 * (SPK-SCHED-010): the welcome says so (family walkthrough issue 12).
 */
export function LookAround() {
  const router = useRouter();
  const browsable = Boolean(useApp().services.config.organizationSlug);
  if (!browsable) return null;
  return (
    <NightLink
      label="Look around without signing in"
      onPress={() => router.push('/discover' as Href)}
      accessibilityHint="Opens Explore, today's schedule and the standings without signing in"
      testID="welcome-browse"
    />
  );
}

/**
 * The front desk's phone, email and hours, for someone who cannot get in: under every way of signing
 * in, in the words of the welcome. Nothing in a build that names no contact.
 */
function NightContact() {
  const styles = useNightStyles();
  const contact = useFacilityContact();
  if (!contact) return null;
  const { phone, email, hours } = contact;
  return (
    <View testID="welcome-desk">
      <Text style={[styles.small, styles.center]}>
        {hours
          ? `Need a hand? The front desk can help. ${hours}`
          : 'Need a hand? The front desk can help.'}
      </Text>
      {phone ? (
        <NightLink
          label={`Call ${phone}`}
          accessibilityHint="Calls the front desk"
          onPress={() => callFacility(phone)}
        />
      ) : null}
      {email ? (
        <NightLink
          label={`Email ${email}`}
          accessibilityHint="Writes to the front desk"
          onPress={() => emailFacility(email)}
        />
      ) : null}
    </View>
  );
}

/**
 * The operator's privacy notice and terms (§4.14), to read before signing in. Nothing in a build
 * that names no address for them.
 */
function NightDocuments() {
  const documents = useDocuments();
  if (documents.length === 0) return null;
  return (
    <View testID="welcome-documents">
      {documents.map(({ document, url }) => (
        <NightLink
          key={document}
          label={DOCUMENT_TITLES[document]}
          accessibilityHint="Opens a web page"
          onPress={() => openDocument(url)}
        />
      ))}
    </View>
  );
}

export const useNightStyles = makeStyles(({ colors }) => ({
  welcome: { backgroundColor: colors.night, flexGrow: 1 },
  welcomeBody: {
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.xxl,
    marginTop: -spacing.xxxl * 2,
    gap: 14,
  },
  logo: {
    width: 48,
    height: 48,
    borderRadius: radius.md,
    backgroundColor: colors.floodlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headline: { ...fonts.bold, fontSize: 34, lineHeight: 40, color: colors.onNight },
  place: { ...type.body, color: colors.nightText },
  flood: {
    height: 56,
    borderRadius: radius.pill,
    backgroundColor: colors.floodlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  floodDisabled: { backgroundColor: colors.nightLine },
  floodText: { ...fonts.bold, fontSize: 17, color: colors.onFloodlight },
  floodTextDisabled: { color: colors.nightMuted },
  pressed: { opacity: 0.8 },
  small: { ...fonts.regular, fontSize: 12, lineHeight: 17, color: colors.nightMuted },
  center: { textAlign: 'center' },
  link: { minHeight: MIN_TOUCH_SIZE, justifyContent: 'center' },
  linkText: { ...fonts.semibold, fontSize: 15, lineHeight: 20, color: colors.floodlight },
  message: { ...type.callout, color: colors.onNight },
}));
