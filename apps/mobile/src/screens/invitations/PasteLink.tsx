/**
 * "Have a link?" (SCR-C-17, SPK-IAM-004, SPK-CAP-001): opens the invitation or claim in a link the
 * person pastes, for when tapping it did not open the app, or when it was read out or printed. The
 * whole message may be pasted. It is the same landing as a tapped link: a closed list of targets,
 * the code kept in memory only and never in a route, and nothing is answered until the person
 * presses the answer on the next screen (§4.13, §4.14). Works signed out too: the code waits for
 * the account that signs in next.
 */
import { useRouter, type Href } from 'expo-router';
import { useState } from 'react';
import { View } from 'react-native';
import { readPastedLink } from '../../links/link-targets';
import { Button } from '../../ui/Button';
import { TextField } from '../../ui/Field';
import { Section } from '../../ui/Section';
import { spacing } from '../../ui/theme';
import { holdSecretOf, routeForTarget } from '../link/LinkLandingScreen';

export function PasteLink() {
  const router = useRouter();
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const open = () => {
    if (text.trim().length === 0) {
      setError('Paste the link first.');
      return;
    }
    const found = readPastedLink(text);
    const route = found.kind === 'target' ? routeForTarget(found.target) : null;
    if (found.kind !== 'target' || route === null) {
      setError(
        'There is no Sportspark link in that text. Paste the whole message you received, not only the code.',
      );
      return;
    }
    holdSecretOf(found.target);
    setText('');
    setError(null);
    router.push(route as Href);
  };
  return (
    <Section title="Have a link?" variant="plain" testID="paste-link">
      <View style={styles.form}>
        <TextField
          label="Invitation link"
          hint="Paste the link, or the whole message it came in."
          value={text}
          onChangeText={(value) => {
            setText(value);
            setError(null);
          }}
          error={error}
          autoCapitalize="none"
          spellCheck={false}
          returnKeyType="go"
          onSubmitEditing={open}
          testID="paste-link-field"
        />
        <Button label="Open invitation" variant="secondary" onPress={open} />
      </View>
    </Section>
  );
}

const styles = { form: { gap: spacing.md } } as const;
