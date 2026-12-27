/**
 * Choosing a person's colour (redesign handoff M 3h "Their colour in your calendar", M 3e;
 * SPK-IAM-008 **Proposed**, amendment PA-21, capability `person_colours`; SPK-UX-009).
 *
 * The five person colours of the theme as a radio group. A colour another family member already
 * has is faded but can still be chosen (the family decides). Colour is never the only cue: every
 * swatch is named for screen readers ("Teal, used by Maya"), the chosen one carries a check, and
 * its name is written under the row.
 */
import { Pressable, View } from 'react-native';
import { useSelectionHaptic } from './ChoiceList';
import { Icon } from './Icon';
import { PERSON_COLOUR_KEYS, type PersonColourKey } from './person-colors';
import { Text } from './Text';
import { fonts, makeStyles, MIN_TOUCH_SIZE, spacing, useTheme } from './theme';

const WORDS: Record<PersonColourKey, string> = {
  pink: 'Pink',
  blue: 'Blue',
  orange: 'Orange',
  teal: 'Teal',
  purple: 'Purple',
};

export function colourName(colour: PersonColourKey): string {
  return WORDS[colour];
}

function list(names: readonly string[]): string {
  if (names.length <= 1) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export interface PersonColourPickerProps {
  label: string;
  value: PersonColourKey;
  onChange: (colour: PersonColourKey) => void;
  /** Who else in the family has each colour (given names). */
  usedBy?: Partial<Record<PersonColourKey, readonly string[]>>;
  disabled?: boolean;
  testID?: string;
}

export function PersonColourPicker({
  label,
  value,
  onChange,
  usedBy = {},
  disabled = false,
  testID,
}: PersonColourPickerProps) {
  const styles = useStyles();
  const theme = useTheme();
  const haptic = useSelectionHaptic();
  const others = [...new Set(PERSON_COLOUR_KEYS.flatMap((key) => usedBy[key] ?? []))];
  return (
    <View style={styles.group} testID={testID}>
      <Text style={styles.label}>{label}</Text>
      <View style={styles.swatches} accessibilityRole="radiogroup" accessibilityLabel={label}>
        {PERSON_COLOUR_KEYS.map((key, index) => {
          const color = theme.personColors[index];
          if (!color) return null;
          const selected = key === value;
          const users = usedBy[key] ?? [];
          return (
            <Pressable
              key={key}
              onPress={() => {
                // Pressing the colour already shown still counts: it makes a derived colour theirs.
                if (!selected) haptic();
                onChange(key);
              }}
              disabled={disabled}
              accessibilityRole="radio"
              accessibilityState={{ checked: selected, disabled }}
              accessibilityLabel={
                users.length > 0 ? `${WORDS[key]}, used by ${list(users)}` : WORDS[key]
              }
              style={styles.target}
              testID={testID ? `${testID}-${key}` : undefined}
            >
              <View
                style={[
                  styles.swatch,
                  { backgroundColor: color.accent },
                  users.length > 0 && !selected ? styles.used : null,
                  selected ? [styles.selected, { borderColor: theme.colors.text }] : null,
                ]}
              >
                {selected ? <Icon name="check" size={20} color={theme.colors.background} /> : null}
              </View>
            </Pressable>
          );
        })}
      </View>
      <Text variant="footnote" tone="muted">
        {`${WORDS[value]}. `}
        {others.length > 0
          ? `Faded colours are already used by ${list(others)}.`
          : 'Each child keeps their colour everywhere in the app.'}
      </Text>
    </View>
  );
}

const SWATCH = 36;

const useStyles = makeStyles(({ colors }) => ({
  group: { gap: spacing.sm },
  label: { ...fonts.semibold, fontSize: 14, color: colors.textMuted },
  swatches: { flexDirection: 'row', gap: spacing.xs },
  target: {
    minWidth: MIN_TOUCH_SIZE,
    minHeight: MIN_TOUCH_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  swatch: {
    width: SWATCH,
    height: SWATCH,
    borderRadius: SWATCH / 2,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 3,
    borderColor: colors.background,
  },
  used: { opacity: 0.35 },
  selected: { borderWidth: 3 },
}));
