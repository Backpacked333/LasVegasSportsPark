/**
 * Sign-in entry (SCR-C-01, SCR-C-02, §4.13). A build that names an identity service
 * (`services.managedSignIn`, `src/config/app-config.ts` `auth`) offers managed sign-in on the night
 * welcome (`ManagedSignInView`; in a browser `BrowserSignInView`, ADR-010). Which service that is stays DEC-018 (Technical lead/account
 * owners, §5.2); a release build that names none says in plain words that signing in to the app is
 * not available yet and that the front desk can help, over the welcome artwork, with the way to
 * account recovery (SCR-C-02). The decision and its owner are in the "Details for support" fold
 * only (PA-11, SPK-UX-011 **Proposed**; ADR-008).
 *
 * Without one, development builds offer the development sign-in instead (src/dev), or, when the app config's
 * `appMode` is `demo`, the redesigned welcome and code (handoff M 5a, 5b: `WelcomeFlow`) with the
 * demo's stand-in for the code provider (src/demo). Both are `null` outside `__DEV__`, so release bundles
 * contain neither (scripts/check-release-bundle.mjs).
 */
import { useRouter } from 'expo-router';
import { View } from 'react-native';
import { onboardingArtwork } from '../../artwork/manifest';
import { DemoWelcome } from '../../demo';
import { DevSignIn } from '../../dev';
import { DocumentButtons } from '../../features/privacy/documents';
import { FacilityContact } from '../../features/support/FacilityContact';
import { useApp } from '../../providers/AppProviders';
import { Artwork } from '../../ui/Artwork';
import { Button } from '../../ui/Button';
import { Screen } from '../../ui/Screen';
import { SupportDetails } from '../../ui/SupportDetails';
import { Text } from '../../ui/Text';
import { layout, makeStyles, spacing } from '../../ui/theme';
import { BrowserSignInView } from './BrowserSignInView';
import { ManagedSignInView } from './ManagedSignInView';

/** What a release build that names no identity service says about signing in (DEC-018). */
export const SIGN_IN_UNAVAILABLE =
  "Signing in to the app isn't available yet. The front desk can help.";

export function SignInScreen() {
  const router = useRouter();
  const { services, session } = useApp();
  const styles = useStyles();
  // Demo mode: the redesigned welcome and code (handoff M 5a, 5b) with the demo's stand-in.
  if (DemoWelcome && services.config.appMode === 'demo') return <DemoWelcome />;
  if (services.browser) {
    return <BrowserSignInView signIn={services.browser.signIn} expired={session.expired} />;
  }
  if (services.managedSignIn) {
    return <ManagedSignInView managedSignIn={services.managedSignIn} expired={session.expired} />;
  }
  if (DevSignIn) return <DevSignIn />;
  return (
    <Screen>
      <View style={styles.page} testID="sign-in-unavailable">
        <Artwork source={onboardingArtwork.welcome} aspectRatio={4 / 3} testID="sign-in-art" />
        <Text variant="title1" heading>
          Sign in
        </Text>
        <Text variant="body">{SIGN_IN_UNAVAILABLE}</Text>
        <FacilityContact />
        <Button
          label="Recover an existing account"
          variant="secondary"
          onPress={() => router.push('/recovery')}
        />
        <DocumentButtons />
        <SupportDetails decisions={['DEC-018']} owner="Technical lead/account owners" />
      </View>
    </Screen>
  );
}

const useStyles = makeStyles(() => ({
  page: { paddingHorizontal: layout.gutter, paddingTop: spacing.md, gap: spacing.lg },
}));
