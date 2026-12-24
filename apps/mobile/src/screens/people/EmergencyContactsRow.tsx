/**
 * The emergency contact row on a child's profile (SPK-IAM-001, §4.14): who the desk or the coach
 * calls when no parent answers, or that nobody is there yet. Shown to the adults who may register
 * the child, who are the ones that may read and change it.
 */
import { useRouter } from 'expo-router';
import { Pressable, View } from 'react-native';
import { useApiQuery } from '../../api/useApiQuery';
import { Icon } from '../../ui/Icon';
import { Text } from '../../ui/Text';
import { fonts, makeStyles, radius, spacing, useTheme } from '../../ui/theme';
import { emergencyContactsRoute, emergencyContactWords } from './emergency-contacts';

export function EmergencyContactsRow({ personId }: { personId: string }) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const list = useApiQuery({
    path: '/people/{id}/emergency-contacts',
    request: { path: { id: personId } },
  });
  // Nothing is said about contacts that could not be read (offline, or not this adult's to read).
  if (!list.data) return null;
  const words = emergencyContactWords(list.data.contacts);
  const missing = list.data.contacts.length === 0;
  return (
    <Pressable
      onPress={() => router.push(emergencyContactsRoute(personId))}
      accessibilityRole="button"
      accessibilityLabel={`Emergency contact. ${words}`}
      style={styles.row}
      testID="child-emergency-contacts"
    >
      <View
        style={[
          styles.icon,
          { backgroundColor: theme.toneBackgrounds[missing ? 'warning' : 'info'] },
        ]}
      >
        <Icon name="call" size={20} color={missing ? theme.colors.warning : theme.colors.info} />
      </View>
      <View style={styles.words}>
        <Text style={styles.title}>Emergency contact</Text>
        <Text
          variant="footnote"
          tone={missing ? undefined : 'muted'}
          style={missing ? { color: theme.colors.warning } : undefined}
          numberOfLines={2}
        >
          {missing ? `▲ ${words}` : words}
        </Text>
      </View>
      <Icon name="chevron_right" size={22} color={theme.colors.primary} />
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 60,
    paddingVertical: spacing.sm,
    borderTopWidth: 1,
    borderTopColor: colors.divider,
  },
  icon: {
    width: 38,
    height: 38,
    borderRadius: radius.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  words: { flex: 1 },
  title: { ...fonts.bold, fontSize: 16, lineHeight: 21, color: colors.text },
}));
