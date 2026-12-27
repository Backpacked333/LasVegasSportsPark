/**
 * What an invitation is called and who it is for; shared with the lists of them.
 */
import { type StatusBadgeProps } from '../../ui/StatusBadge';
import { formatDateTime } from '../account/components/account-data';
import { type Schema } from '@sportspark/api-client';

export type FamilyView = Schema<'InvitationView'>;

export type InvitationState = FamilyView['effectiveStatus'];

const RELATIONSHIP_LABELS: Record<FamilyView['relationshipKind'], string> = {
  guardian: 'Guardian',
  caregiver: 'Caregiver',
  delegate: 'Delegate',
};

/** Query keys of the invitation reads, refreshed after an answer. */
export const INVITATION_KEYS = {
  familyList: ['api', '/me/invitations'] as const,
  family: ['api', '/me/invitations/{id}'] as const,
  teamList: ['api', '/me/team-invitations'] as const,
  team: ['api', '/team-invitations/{id}'] as const,
};

/** journeys.md section 3: "Accepted", "Declined", "Expired", "Revoked". */
export function invitationStateLabel(state: unknown): string {
  switch (state) {
    case 'accepted':
      return 'Accepted';
    case 'declined':
      return 'Declined';
    case 'expired':
      return 'Expired';
    case 'revoked':
      return 'Revoked';
    default:
      return 'No longer open';
  }
}

/** The badge of an invitation in its effective state: open (with its expiry) or closed. */
export function invitationStatus(state: InvitationState, expiresAt: string): StatusBadgeProps {
  if (state === 'pending')
    return { tone: 'info', label: `Open until ${formatDateTime(expiresAt)}` };
  return { tone: 'neutral', label: invitationStateLabel(state) };
}

export function relationshipLabel(kind: FamilyView['relationshipKind']): string {
  return RELATIONSHIP_LABELS[kind];
}

/** The people an invitation covers, by the names the API gives (fixed at issue). */
export function subjectsText(subjects: FamilyView['subjects']): string {
  const names = subjects.map((s) => s.displayName).filter((n) => n.length > 0);
  if (names.length === 0) return 'People not named';
  if (names.length === 1) return names[0] as string;
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
