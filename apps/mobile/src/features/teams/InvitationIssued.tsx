/**
 * The outcome of `POST /v1/team-entries/{id}/invitations` (SCR-C-23, SCR-C-27; SPK-IAM-004,
 * SPK-CAP-001). The API returns the invitation token once to the inviter, who shares the link with
 * the native share sheet, and says whether the invitation is also emailed. The token is never
 * logged, stored or shown as text. The link opens the SCR-C-39 link landing
 * (src/links/link-targets.ts); the message also says how to get in without it.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { Share, Text, View } from 'react-native';
import { buildAppLink } from '../../links/link-targets';
import { invitationMessage } from '../../links/share-text';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { StatusBadge } from '../../ui/StatusBadge';
import { makeStyles, spacing, type } from '../../ui/theme';
import { invitationStatus } from './status';

type Issued = Schema<'TeamInvitationIssued'>;

/**
 * The audit reason of a revoke after a team invitation's one-time link was lost: a retry under the
 * same key was answered IDEMPOTENCY_SECRET_WITHHELD (§4.14, ui/SecretWithheld).
 */
export const WITHHELD_REVOKE_REASON =
  'The invitation link was not received by the app; revoked by the captain to issue a new one.';

/**
 * Where a team invitation answered meanwhile appears (ui/SecretWithheld `answeredShownAt`): the
 * open invitations list only pending ones (`pendingInvitations`), so an accepted one is found on the
 * roster (`roster`, the phrase given) and a declined one nowhere.
 */
export function answeredTeamInvitationAt(roster: string): (state: string) => string | null {
  return (state) => (state === 'accepted' ? roster : null);
}

export function InvitationIssued({
  invitation,
  recipient,
  contact = null,
  teamName,
}: {
  invitation: Issued;
  /** "ada@example.com" or a roster suggestion's name. */
  recipient: string;
  /** The email or phone the invitation was sent to, when it names one. */
  contact?: string | null;
  teamName: string;
}) {
  const styles = useStyles();
  const { linkHost } = useApp().services.config;
  const [shareFailed, setShareFailed] = useState(false);
  const share = async () => {
    setShareFailed(false);
    try {
      await Share.share({
        message: invitationMessage({
          lead: `You are invited to join ${teamName}.`,
          link: buildAppLink(
            { to: 'team-invitation', id: invitation.id, token: invitation.token },
            linkHost,
          ),
          contact,
        }),
      });
    } catch {
      setShareFailed(true);
    }
  };
  return (
    <View style={styles.box} testID={`invitation-issued-${invitation.id}`}>
      <StatusBadge {...invitationStatus(invitation)} />
      <Text style={styles.body}>{`Invitation for ${recipient}.`}</Text>
      <Text style={styles.caption}>
        {invitation.recipientPersonId
          ? 'They see it in their app. You can share the link too: this is the only time the app can show it.'
          : invitation.emailDelivery === 'not_sent'
            ? 'Not sent. Share this link with the player: this is the only time the app can show it.'
            : `An email is on its way to ${invitation.emailedTo ?? recipient}. You can share the link too: this is the only time the app can show it.`}
      </Text>
      <Button
        label={`Share the invitation for ${recipient}`}
        onPress={() => void share()}
        variant="secondary"
      />
      {shareFailed ? (
        <Text style={styles.body}>The share sheet could not open. Try again.</Text>
      ) : null}
    </View>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  box: { gap: spacing.xs, paddingVertical: spacing.xs },
  body: { ...type.body, color: colors.text },
  caption: { ...type.caption, color: colors.textMuted },
}));
