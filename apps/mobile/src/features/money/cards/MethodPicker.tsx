/**
 * Choosing what to pay with (handoff M 2b "Change", M 1f "same behavior as Pay sheet 2b";
 * SPK-PAY-007, SPK-PAY-017 **Proposed**, PA-16): one list and one choice for the Pay sheet, Review,
 * a balance, a team share and paying again. The methods are `pay-methods.ts`; adding a card is
 * `AddCard.tsx`.
 */
import { useState } from 'react';
import { Pressable, View } from 'react-native';
import { Button } from '../../../ui/Button';
import { InfoCard } from '../../../ui/InfoCard';
import { Text } from '../../../ui/Text';
import { fonts, makeStyles, radius, spacing } from '../../../ui/theme';
import { usePayMethods, type PayMethod, type PayMethods } from '../pay-methods';
import { AddCard, AddCardNote, useAddCard } from './AddCard';

export const ADD_A_CARD = 'Add a card';

/** The methods as a radio list, with "+ Add a card" under them when one can be saved. */
export function MethodList({
  methods,
  selected,
  onSelect,
  label = 'Payment method',
  heading,
  onAdd,
  adding = false,
  disabled = false,
}: {
  methods: readonly PayMethod[];
  selected: string | null;
  onSelect: (key: string) => void;
  /** What a screen reader calls the list. */
  label?: string;
  heading?: string | null;
  onAdd?: (() => void) | null;
  adding?: boolean;
  disabled?: boolean;
}) {
  const styles = useStyles();
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel={label} style={styles.choices}>
      {heading ? (
        <Text variant="footnote" tone="muted" style={styles.semibold}>
          {heading}
        </Text>
      ) : null}
      {methods.map((m) => (
        <Pressable
          key={m.key}
          accessibilityRole="radio"
          accessibilityLabel={m.label}
          accessibilityState={{ checked: selected === m.key }}
          onPress={() => onSelect(m.key)}
          disabled={disabled}
          style={styles.choice}
          testID={`method-${m.key}`}
        >
          <View style={[styles.radio, selected === m.key ? styles.radioOn : null]}>
            {selected === m.key ? <View style={styles.radioDot} /> : null}
          </View>
          <View style={styles.words}>
            <Text variant="callout" style={styles.bold}>
              {m.label}
            </Text>
            {m.listCaption ? (
              <Text variant="footnote" tone="muted">
                {m.listCaption}
              </Text>
            ) : null}
          </View>
        </Pressable>
      ))}
      {onAdd ? (
        <Pressable
          onPress={onAdd}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={ADD_A_CARD}
          accessibilityState={{ expanded: adding }}
          style={styles.add}
          testID="pay-add-card"
        >
          <Text variant="callout" tone="accent" style={styles.semibold}>
            {`+ ${ADD_A_CARD}`}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

export interface MethodChoice {
  pay: PayMethods;
  /** The methods that can be chosen here. */
  methods: readonly PayMethod[];
  /** The chosen one: the person's own choice, else the first. */
  method: PayMethod | null;
  pick: (key: string) => void;
  adding: boolean;
  setAdding: (adding: boolean) => void;
  add: ReturnType<typeof useAddCard>;
}

/** `savedOnly`: what is paid charges a card again later, so only a saved card will do. */
export function useMethodChoice(active = true, savedOnly = false): MethodChoice {
  const pay = usePayMethods(active);
  const [picked, setPicked] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const add = useAddCard(pay.offer, (saved) => {
    setPicked(saved.id);
    setAdding(false);
  });
  const methods = savedOnly ? pay.methods.filter((m) => m.saved !== null) : pay.methods;
  return {
    pay,
    methods,
    method: methods.find((m) => m.key === picked) ?? methods[0] ?? null,
    pick: setPicked,
    adding,
    setAdding,
    add,
  };
}

/** The list with everything around it: the saved cards loading or not loading, and adding one. */
export function MethodPicker({
  choice,
  disabled = false,
  onPicked,
}: {
  choice: MethodChoice;
  disabled?: boolean;
  onPicked?: () => void;
}) {
  const styles = useStyles();
  const { pay, methods, method, adding, add } = choice;
  const loading = pay.savedOn && pay.query.data === undefined && !pay.query.isError;
  const failed = pay.savedOn && pay.query.data === undefined && pay.query.isError;
  return (
    <View style={styles.picker} testID="method-picker">
      {loading ? (
        <Text variant="callout" tone="muted">
          Loading your saved cards…
        </Text>
      ) : failed ? (
        <InfoCard
          tone="warning"
          icon="credit_card_off"
          message="Your saved cards couldn't be loaded."
        >
          <Button label="Try again" variant="secondary" onPress={() => void pay.query.refetch()} />
        </InfoCard>
      ) : null}
      <MethodList
        methods={methods}
        selected={method?.key ?? null}
        onSelect={(key) => {
          choice.pick(key);
          onPicked?.();
        }}
        disabled={disabled}
        onAdd={pay.savedOn ? () => choice.setAdding(!adding) : null}
        adding={adding}
      />
      {pay.savedOn && adding ? (
        <AddCard offer={pay.offer} adding={add} disabled={disabled} testID="method-add-card" />
      ) : null}
      {pay.savedOn ? <AddCardNote adding={add} testID="method-add-note" /> : null}
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  picker: { gap: spacing.sm },
  choices: { gap: spacing.sm },
  semibold: { ...fonts.semibold },
  bold: { ...fonts.bold },
  words: { flex: 1, gap: 2 },
  add: { minHeight: 44, justifyContent: 'center', paddingHorizontal: spacing.xs },
  choice: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 56,
    paddingHorizontal: spacing.md,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
  },
  radio: {
    width: 24,
    height: 24,
    borderRadius: radius.pill,
    borderWidth: 2,
    borderColor: colors.control,
    alignItems: 'center',
    justifyContent: 'center',
  },
  radioOn: { borderColor: colors.primary },
  radioDot: { width: 12, height: 12, borderRadius: radius.pill, backgroundColor: colors.primary },
}));
