/**
 * A child's emergency contacts (SPK-IAM-001, §4.14, §4.9): up to two people the desk or the coach
 * calls when no parent answers. The step after "Add a child" (which can be left for later) and the
 * screen behind the row on the child's profile.
 *
 * - `GET` and `PUT /v1/people/{id}/emergency-contacts`, for the adults who may register the child;
 *   anyone else gets "not available". The whole list is saved with its revision, so a change made
 *   on another phone meanwhile is shown and never overwritten.
 * - The person needs no account and gains nothing by being named here, and the screen says so.
 * - Offline, saving waits for a connection.
 */
import type { Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useLocalSearchParams, useRouter, type Href } from 'expo-router';
import { useContext, useState } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useHousehold } from '../../features/home/household';
import { useConnectivity } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandError';
import { TextField } from '../../ui/Field';
import { Icon } from '../../ui/Icon';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Text } from '../../ui/Text';
import { useToast } from '../../ui/Toast';
import { fonts, layout, makeStyles, MIN_TOUCH_SIZE, spacing, type, useTheme } from '../../ui/theme';
import { peopleRoutes } from '../account/YouHub';
import {
  contactProblems,
  EMERGENCY_CONTACT_LIMIT,
  EMERGENCY_CONTACTS_KEY,
  EMPTY_CONTACT,
  isBlank,
  type ContactDraft,
} from './emergency-contacts';

type After = 'added' | 'added_care' | null;

function Form({
  personId,
  givenName,
  list,
  after,
}: {
  personId: string;
  givenName: string;
  list: Schema<'EmergencyContacts'>;
  after: After;
}) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const toast = useToast();
  const queryClient = useQueryClient();
  const insets = useContext(SafeAreaInsetsContext);
  const offline = useConnectivity().reachable === false;
  const [drafts, setDrafts] = useState<ContactDraft[]>(() =>
    list.contacts.length > 0
      ? list.contacts.map(({ name, phone, relationship }) => ({ name, phone, relationship }))
      : [EMPTY_CONTACT],
  );
  const [checked, setChecked] = useState(false);
  const save = useApiCommand('put', '/people/{id}/emergency-contacts');
  const problems = drafts.map(contactProblems);
  const filled = drafts.filter((d) => !isBlank(d));
  // Nothing typed and nothing stored: there is nothing to save yet.
  const nothing = filled.length === 0 && list.contacts.length === 0;

  const leave = () => {
    if (after === 'added_care') router.replace(peopleRoutes.careNotes(personId));
    else if (router.canGoBack()) router.back();
    else router.replace('/account' as Href);
  };
  const change = (index: number, part: Partial<ContactDraft>) =>
    setDrafts((all) => all.map((d, i) => (i === index ? { ...d, ...part } : d)));

  const submit = async () => {
    setChecked(true);
    if (problems.some((p) => Object.keys(p).length > 0)) return;
    try {
      await save.submit({
        path: { id: personId },
        body: {
          expectedRevision: list.revision,
          contacts: filled.map((d) => ({
            name: d.name.trim(),
            phone: d.phone.trim(),
            relationship: d.relationship.trim(),
          })),
        },
      });
      await queryClient.invalidateQueries({ queryKey: [...EMERGENCY_CONTACTS_KEY] });
      toast.show({
        message:
          filled.length === 0
            ? `${givenName} has no emergency contact now.`
            : `Saved ${givenName}'s emergency contact.`,
      });
      leave();
    } catch {
      // Shown below; what was typed is kept.
    }
  };

  return (
    <View testID="emergency-contacts">
      <View style={[styles.bar, { paddingTop: (insets?.top ?? 0) + spacing.xs }]}>
        <Pressable
          onPress={leave}
          accessibilityRole="button"
          accessibilityLabel="Close"
          style={styles.barButton}
          disabled={save.isProcessing}
        >
          <Icon name="close" size={24} color={theme.colors.text} />
        </Pressable>
        <Text style={styles.barTitle} accessibilityRole="header" numberOfLines={1}>
          {`${givenName}'s emergency contact`}
        </Text>
        <View style={styles.barButton} />
      </View>
      <View style={styles.body}>
        <Text variant="callout" tone="muted">
          {`If ${givenName} is hurt, we call you first. If you do not answer, we call this person. Choose someone who can come quickly, and tell them they are on the list.`}
        </Text>
        {drafts.map((draft, index) => (
          <View key={index} style={styles.contact}>
            {drafts.length > 1 ? (
              <Text style={styles.label} accessibilityRole="header">
                {index === 0 ? 'Call first' : 'Call second'}
              </Text>
            ) : null}
            <TextField
              label="Name"
              value={draft.name}
              onChangeText={(name) => change(index, { name })}
              autoCapitalize="words"
              maxLength={120}
              error={checked ? problems[index]?.name : null}
              testID={`emergency-name-${index}`}
            />
            <TextField
              label="Phone"
              value={draft.phone}
              onChangeText={(phone) => change(index, { phone })}
              keyboardType="phone-pad"
              maxLength={32}
              error={checked ? problems[index]?.phone : null}
              testID={`emergency-phone-${index}`}
            />
            <TextField
              label={`Who they are to ${givenName}`}
              hint="For example aunt, grandfather or neighbor."
              value={draft.relationship}
              onChangeText={(relationship) => change(index, { relationship })}
              maxLength={60}
              error={checked ? problems[index]?.relationship : null}
              testID={`emergency-relationship-${index}`}
            />
            {drafts.length > 1 || !isBlank(draft) ? (
              <Button
                label={draft.name.trim() ? `Remove ${draft.name.trim()}` : 'Remove'}
                variant="text"
                onPress={() =>
                  setDrafts((all) => {
                    const rest = all.filter((_, i) => i !== index);
                    return rest.length > 0 ? rest : [EMPTY_CONTACT];
                  })
                }
              />
            ) : null}
          </View>
        ))}
        {drafts.length < EMERGENCY_CONTACT_LIMIT ? (
          <Button
            label="Add a second person"
            variant="secondary"
            onPress={() => setDrafts((all) => [...all, EMPTY_CONTACT])}
          />
        ) : null}
        <Text variant="footnote" tone="muted">
          Only our front desk, the managers and the coach of the day can see this. The person does
          not need an account and cannot see or change anything in yours.
        </Text>
        {offline ? (
          <Text variant="footnote" tone="muted">
            Saving needs a connection.
          </Text>
        ) : null}
        {save.error ? (
          <CommandError
            error={save.error}
            onRetry={() => void submit()}
            onReload={() => {
              save.reset();
              void queryClient.invalidateQueries({ queryKey: [...EMERGENCY_CONTACTS_KEY] });
            }}
          />
        ) : null}
        <Button
          label="Save"
          size="lg"
          block
          busy={save.isProcessing}
          disabled={offline || nothing}
          onPress={() => void submit()}
          testID="emergency-save"
        />
        {after ? (
          <Button
            label="Not now"
            variant="text"
            block
            disabled={save.isProcessing}
            onPress={leave}
            testID="emergency-later"
          />
        ) : null}
      </View>
    </View>
  );
}

export function EmergencyContactsScreen({
  personId,
  after = null,
}: {
  personId: string | undefined;
  after?: After;
}) {
  const { names } = useHousehold();
  const list = useApiQuery({
    path: '/people/{id}/emergency-contacts',
    request: { path: { id: personId ?? '' } },
    enabled: !!personId,
  });
  const givenName = personId ? (names.get(personId) ?? 'Your child') : 'Your child';
  return (
    <Screen>
      <RequireSession what="emergency contacts">
        <QueryBoundary
          query={list}
          label="the emergency contact"
          empty={{ title: 'Not available', description: '' }}
        >
          {(data) => (
            <Form
              key={data.revision}
              personId={data.personId}
              givenName={givenName}
              list={data}
              after={after}
            />
          )}
        </QueryBoundary>
      </RequireSession>
    </Screen>
  );
}

/** Route entry: `/people/<id>/emergency-contacts` (an opaque id only). */
export function EmergencyContactsRoute() {
  const { id, after } = useLocalSearchParams<{ id?: string; after?: string }>();
  return (
    <EmergencyContactsScreen
      personId={typeof id === 'string' ? id : undefined}
      after={after === 'added' || after === 'added_care' ? after : null}
    />
  );
}

const useStyles = makeStyles(({ colors }) => ({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  barButton: {
    minWidth: MIN_TOUCH_SIZE,
    minHeight: MIN_TOUCH_SIZE,
    alignItems: 'center',
    justifyContent: 'center',
  },
  barTitle: {
    flex: 1,
    ...fonts.bold,
    fontSize: 18,
    lineHeight: 24,
    color: colors.text,
    textAlign: 'center',
  },
  body: { paddingHorizontal: layout.gutter, gap: spacing.md },
  contact: { gap: spacing.md },
  label: { ...type.title3, ...fonts.semibold, color: colors.text, marginTop: spacing.sm },
}));
