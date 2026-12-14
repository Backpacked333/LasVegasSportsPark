/**
 * Whose records a screen shows (SCR-C-32, SCR-C-34, SCR-C-35): waits for `GET /v1/me`, lets the
 * customer choose between themselves and the people the API says they may act for, and renders
 * the screen body for the chosen person. The choice is screen state, never a route parameter
 * (§4.14). With `everyone`, the picker also offers "Everyone" (each person's records under their
 * name); `startWithEveryone` opens on it, for a way in that counted everyone's records (You's
 * "Registrations, 6 active"; family walkthrough issue 7). States: loading; empty (no linked person and nobody shared); error with code; offline
 * with nothing cached; unavailable.
 */
import { presentationForError } from '@sportspark/api-client';
import { useState, type ReactNode } from 'react';
import { View } from 'react-native';
import { useConnectivity, useNow } from '../../providers/AppProviders';
import { QueryErrorView } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { useAccountPeople, type AccountPerson } from './people';
import { Section } from '../../ui/Section';
import { Text } from '../../ui/Text';
import { ChoiceCard, ChoiceGroup } from '../../ui/ChoiceList';
import { layout, makeStyles, spacing } from '../../ui/theme';

/** The picker's value for "Everyone". */
const EVERYONE = 'everyone';

export function PeopleGate({
  pickerLabel,
  everyone = false,
  startWithEveryone = false,
  everyoneHeader,
  children,
}: {
  /** "Show enrollments for". */
  pickerLabel: string;
  /** Offer "Everyone" first in the picker. */
  everyone?: boolean;
  /** Open on "Everyone" (only with `everyone`). */
  startWithEveryone?: boolean;
  /** Shown above everyone's records while "Everyone" is chosen (All payments' total due). */
  everyoneHeader?: ReactNode;
  children: (person: AccountPerson) => ReactNode;
}) {
  const { me, people, namesLoading, namesError, refetchNames } = useAccountPeople();
  const { reachable } = useConnectivity();
  const now = useNow();
  const [selected, setSelected] = useState<string | null>(
    everyone && startWithEveryone ? EVERYONE : null,
  );
  const styles = useStyles();

  if (me.data === undefined) {
    if (me.error) {
      const presentation = presentationForError(me.error);
      if (presentation === 'unavailable') return <StateView variant="unavailable" />;
      if (presentation !== 'offline') {
        return <StateView variant="error" error={me.error} onRetry={() => void me.refetch()} />;
      }
    }
    if (me.error || me.fetchStatus === 'paused' || reachable === false) {
      return (
        <StateView
          variant="offline-stale"
          offline
          updatedAt={null}
          now={now}
          onRetry={() => void me.refetch()}
        />
      );
    }
    return <StateView variant="loading" label="your account" />;
  }
  if (people.length === 0) {
    if (namesLoading) return <StateView variant="loading" label="your family members" />;
    return (
      <StateView
        variant="empty"
        title="Nobody to show yet"
        description="Your account is not linked to a participant yet, and nobody has shared a family member with you. Finish setting up your account from You."
      />
    );
  }
  const all = everyone && selected === EVERYONE && people.length > 1;
  const person = people.find((p) => p.personId === selected) ?? people[0];
  if (!person) return null;
  return (
    <>
      {people.length > 1 ? (
        // Whose records are shown; hidden when the account acts only for itself.
        <View style={styles.picker}>
          <Text variant="caption" tone="muted">
            {pickerLabel}
          </Text>
          <ChoiceGroup label={pickerLabel}>
            {everyone ? (
              <ChoiceCard
                option={{ value: EVERYONE, label: 'Everyone' }}
                mode="single"
                checked={all}
                onPress={() => setSelected(EVERYONE)}
              />
            ) : null}
            {people.map((p) => (
              <ChoiceCard
                key={p.personId}
                option={{ value: p.personId, label: p.displayName }}
                mode="single"
                checked={!all && person.personId === p.personId}
                onPress={() => setSelected(p.personId)}
              />
            ))}
          </ChoiceGroup>
        </View>
      ) : null}
      {namesLoading ? (
        <Section title="Family members">
          <Text variant="caption" tone="muted">
            Loading the other people on your account…
          </Text>
        </Section>
      ) : null}
      {namesError ? (
        <Section title="Family members">
          <QueryErrorView error={namesError} onRetry={refetchNames} />
        </Section>
      ) : null}
      {all ? everyoneHeader : null}
      {all
        ? people.map((p) => (
            <View key={p.personId} testID={`people-gate-${p.personId}`}>
              <Text variant="title3" heading style={styles.personHeading}>
                {p.self ? 'Yours' : p.displayName}
              </Text>
              {children(p)}
            </View>
          ))
        : children(person)}
    </>
  );
}

const useStyles = makeStyles(() => ({
  picker: { paddingHorizontal: layout.gutter, paddingVertical: spacing.sm, gap: spacing.xs },
  personHeading: { paddingHorizontal: layout.gutter, paddingTop: spacing.lg },
}));
