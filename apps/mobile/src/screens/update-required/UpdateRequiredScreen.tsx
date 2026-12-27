/**
 * SCR-C-39 "Update required" (§4.13, SPK-AT-027). Shown over everything when the API answers that
 * this build is below the minimum supported version. The answer itself (CLIENT_UPDATE_REQUIRED,
 * HTTP 426) is proposed in DEC-092, and the minimum version and update behaviour are DEC-061
 * (Technical lead/operator).
 *
 * "Update the app" opens this phone's store page (or the test track's page during a pilot), which the
 * build names in `SPORTSPARK_IOS_STORE_URL` and `SPORTSPARK_ANDROID_STORE_URL`. A build that names
 * none says where to update in words, and has no button that leads nowhere.
 *
 * It is announced to screen readers once, when it appears, like every other state view
 * (`ui/announce`: a live region on Android, an announcement on iOS; SPK-UX-009, NA-A01), and the app
 * it covers is hidden from them while it shows (`navigation/UpdateGate`). The app underneath keeps
 * reading while covered, and each read answers 426 again: the words never change, so a later answer
 * is not announced again, and the providers keep the first answer (its reference with it), so the
 * Android live region's content does not change either (R4-CLIENTS-A11Y-COPY-04).
 *
 * Wording (PA-11, ADR-008): plain words and what to do next. The request's reference stays in view
 * (quietly, selectable to copy), because the live region's words must not change while it shows.
 */
import type { UpdateRequiredError } from '@sportspark/api-client';
import { useState } from 'react';
import { Linking, Platform, StyleSheet } from 'react-native';
import { LiveRegion, sentences } from '../../ui/announce';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { makeStyles, spacing } from '../../ui/theme';

/** In a browser the newest version is one reload away (section 3.7 of the ADR-010 specification). */
export const NEW_VERSION_TITLE = 'A new version is ready';
export const NEW_VERSION_TEXT = 'Reload the page to go on. A registration you started is kept.';

/** What a screen reader hears when the update screen appears, with the next action. */
export const UPDATE_REQUIRED_ANNOUNCEMENT = sentences(
  'Update required',
  'This version of the app is no longer supported',
  "Update the app from your device's app store",
);

/** The same where the screen has a button that opens the update. */
export const UPDATE_BUTTON_ANNOUNCEMENT = sentences(
  'Update required',
  'This version of the app is no longer supported',
  'Update the app to continue',
);

export function UpdateRequiredScreen({
  error,
  appVersion,
  storeUrl = null,
}: {
  error: UpdateRequiredError;
  appVersion: string;
  /** This phone's store page for the app; `null` when the build names none. */
  storeUrl?: string | null;
}) {
  const styles = useStyles();
  const [notOpened, setNotOpened] = useState(false);
  if (Platform.OS === 'web') return <NewVersion error={error} />;
  const inWords = storeUrl === null || notOpened;
  return (
    <LiveRegion
      style={styles.overlay}
      accessibilityViewIsModal
      announcement={inWords ? UPDATE_REQUIRED_ANNOUNCEMENT : UPDATE_BUTTON_ANNOUNCEMENT}
      testID="update-required"
    >
      <StatusBadge tone="danger" label="Update required" />
      <Text variant="title1" heading>
        This version of the app is no longer supported
      </Text>
      <Text variant="body">
        You have version {appVersion}
        {error.minimumVersion ? `; version ${error.minimumVersion} or later is required` : ''}.{' '}
        {inWords
          ? "Update the app from your device's app store to continue."
          : 'Update the app to continue.'}
      </Text>
      {storeUrl === null ? null : (
        <Button
          label="Update the app"
          accessibilityHint="Opens the page where you can update"
          onPress={() => {
            setNotOpened(false);
            Linking.openURL(storeUrl).catch(() => setNotOpened(true));
          }}
        />
      )}
      {error.correlationId ? (
        <Text variant="footnote" tone="muted" selectable>
          Reference: {error.correlationId}
        </Text>
      ) : null}
    </LiveRegion>
  );
}

function NewVersion({ error }: { error: UpdateRequiredError }) {
  const styles = useStyles();
  return (
    <LiveRegion
      style={styles.overlay}
      accessibilityViewIsModal
      announcement={sentences(NEW_VERSION_TITLE, NEW_VERSION_TEXT)}
      testID="update-required"
    >
      <Text variant="title1" heading>
        {NEW_VERSION_TITLE}
      </Text>
      <Text variant="body">{NEW_VERSION_TEXT}</Text>
      <Button label="Reload" onPress={() => globalThis.location.reload()} />
      {error.correlationId ? (
        <Text variant="footnote" tone="muted" selectable>
          Reference: {error.correlationId}
        </Text>
      ) : null}
    </LiveRegion>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  overlay: {
    ...StyleSheet.absoluteFill,
    backgroundColor: colors.background,
    padding: spacing.xl,
    gap: spacing.md,
    justifyContent: 'center',
  },
}));
