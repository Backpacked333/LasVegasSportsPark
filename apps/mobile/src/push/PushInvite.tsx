/**
 * Asks, in the app's own words, before the phone does (§4.13 "Native permission explanations",
 * DEC-061): shown where the person has just got something they would want to hear about, a new
 * registration or a week with something in it. "Not now" is kept, and Preferences still offers it.
 * Nothing is shown where this build cannot notify, or once the person or the phone has answered.
 */
import { View, type StyleProp, type ViewStyle } from 'react-native';
import { Button } from '../ui/Button';
import { InfoCard } from '../ui/InfoCard';
import { spacing } from '../ui/theme';
import { usePush } from './PushProvider';

export const PUSH_EXPLANATION =
  'We can tell you on this phone when a game moves or is canceled, a place opens up or something needs your answer.';

export function PushInvite({ style }: { style?: StyleProp<ViewStyle> }) {
  const push = usePush();
  const open =
    (push.choice === null && (push.status === 'undetermined' || push.status === 'granted')) ||
    // The app was installed again: the choice stayed, the phone's permission did not.
    (push.choice === 'on' && push.status === 'undetermined');
  if (!open) return null;
  return (
    <InfoCard
      icon="notifications"
      title="Hear about changes"
      message={PUSH_EXPLANATION}
      style={style}
      testID="push-invite"
    >
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: spacing.sm }}>
        <Button
          label="Turn on notifications"
          busy={push.busy}
          onPress={() => void push.turnOn()}
          accessibilityHint="Your phone asks you to allow it"
        />
        <Button label="Not now" variant="secondary" disabled={push.busy} onPress={push.decline} />
      </View>
    </InfoCard>
  );
}
