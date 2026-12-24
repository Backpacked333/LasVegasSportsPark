/**
 * What this person may do for someone else (SCR-C-02, SCR-C-31; SPK-IAM-003, SPK-IAM-005): the six
 * permissions are listed one by one with a glyph and words ("Allowed", "Not allowed", "Under
 * review", "Starts <date>"), so one permission never reads as implying another and status is never
 * colour alone (SPK-UX-009). Whether a permission is in effect comes from `GET /v1/me` `authorities`
 * only; the grants from `GET /v1/me/access-grants`, when given, add their dates, source and a
 * disputed-access review. The client infers nothing from family-group membership.
 *
 * `PersonAccessCard` is a person card (PA-11, ADR-008 visual system v2): a `Card` headed by the
 * person's avatar and name (`PersonHeading`), the permissions, then the card's actions.
 */
import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useSupervisedPickup } from '../../../api/supervised-pickup';
import { Card } from '../../../ui/Card';
import { fonts, makeStyles, spacing, type, useTheme } from '../../../ui/theme';
import { permissionState, type GrantView } from '../../family/grants';
import {
  GRANT_PERMISSIONS,
  listPermissions,
  personNameText,
  usePersonName,
  useSpokenPermissions,
  type Authority,
} from './account-data';
import { PersonHeading } from './PersonHeading';
import { useKnownFacilityZone } from '../../../features/today/known-zone';

export function PersonAccessCard({
  authority,
  index,
  name: givenName,
  grants,
  children,
}: {
  authority: Authority;
  index: number;
  /** The person's name when the screen already read it; otherwise it is read here. */
  name?: string;
  /** This account's grants over the person; undefined while not loaded. */
  grants?: readonly GrantView[];
  children?: ReactNode;
}) {
  const { colors } = useTheme();
  const styles = useStyles();
  const spoken = useSpokenPermissions()(authority.permissions);
  const pickup = useSupervisedPickup() || spoken.includes('collect');
  const zone = useKnownFacilityZone().zone;
  const read = personNameText(usePersonName(givenName ? '' : authority.subjectPersonId));
  const name = givenName ?? read;
  return (
    <Card style={styles.card} testID={`person-access-${index}`}>
      <PersonHeading name={name} personId={authority.subjectPersonId} />
      <View accessibilityRole="list" accessibilityLabel={`What you may do for ${name}`}>
        {GRANT_PERMISSIONS.filter((g) => pickup || g.permission !== 'collect').map((g) => {
          const state = permissionState(
            g.permission,
            authority.permissions.includes(g.permission),
            grants,
            zone,
          );
          const detail = state.note ? `${g.detail}. ${state.note}` : g.detail;
          return (
            <View
              key={g.permission}
              style={styles.row}
              accessible
              accessibilityLabel={`${g.label}: ${state.label.toLowerCase()}. ${detail}`}
            >
              <Text
                style={[styles.glyph, { color: colors[state.tone] }]}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
              >
                {state.glyph}
              </Text>
              <View style={styles.text}>
                <Text style={styles.label}>
                  {g.label}: {state.label}
                </Text>
                <Text style={styles.caption}>{detail}</Text>
              </View>
            </View>
          );
        })}
      </View>
      {children}
    </Card>
  );
}

/** One line per person: "Sam Rivera: View, Register and Pay" (SCR-C-02 restored access). */
export function PersonAccessLine({ authority }: { authority: Authority }) {
  const styles = useStyles();
  const name = personNameText(usePersonName(authority.subjectPersonId));
  const text = `${name}: ${listPermissions(authority.permissions)}`;
  return (
    <View style={styles.line} accessible accessibilityLabel={text}>
      <Text style={styles.label}>{name}</Text>
      <Text style={styles.caption}>{listPermissions(authority.permissions)}</Text>
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  card: { gap: spacing.sm },
  row: { flexDirection: 'row', gap: spacing.sm, alignItems: 'flex-start', minHeight: 32 },
  glyph: { ...type.body, ...fonts.bold, width: 20, textAlign: 'center' },
  text: { flex: 1 },
  label: { ...type.body, ...fonts.semibold, color: colors.text },
  caption: { ...type.caption, color: colors.textMuted },
  line: {
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.border,
  },
}));
