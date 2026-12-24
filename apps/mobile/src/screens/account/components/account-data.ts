/**
 * Account data shared by SCR-C-01, SCR-C-02, SCR-C-17, SCR-C-30, SCR-C-31 and SCR-C-36: who is
 * signed in and what they may do (`GET /v1/me`), one person's name (`GET /v1/person-names`, names
 * only: never a date of birth or contact point, §4.14), the six action-specific permissions
 * (SPK-IAM-003) and date wording.
 *
 * The client never decides authorization: `authorities` is the API's statement of the permissions
 * this person holds over others right now (never inferred from household membership, §4.5). A
 * person the viewer may not read is "not available", with no hint that a record exists (§4.10).
 */
import type { Schema } from '@sportspark/api-client';
import { usePersonNames } from '../../../api/person-names';
import { useSupervisedPickup } from '../../../api/supervised-pickup';
import { useApiQuery, type ApiQueryResult } from '../../../api/useApiQuery';
import { useApp } from '../../../providers/AppProviders';

export type GrantPermission = Schema<'GrantPermission'>;
/**
 * The OpenAPI document marks the `Person` component itself as nullable (the `.nullable()` of
 * `MeResponse.person` leaked into the shared component; reported), so the non-null form is named.
 */
export type Person = NonNullable<Schema<'Person'>>;

/** `GET /v1/me`; `person` is `null` while the account is not linked to a person yet. */
export type MeData = Schema<'Me'>;
export type Authority = MeData['authorities'][number];

export const ME_QUERY_KEY = ['api', '/me'] as const;

export function useMe(): ApiQueryResult<'/me'> {
  const { session } = useApp();
  return useApiQuery({ path: '/me', enabled: session.status === 'signed_in' });
}

/** The six permissions in the order of SPK-IAM-003, each with the words the customer sees. */
export const GRANT_PERMISSIONS: readonly {
  permission: GrantPermission;
  label: string;
  detail: string;
}[] = [
  { permission: 'view', label: 'View', detail: 'See schedules, registrations and records' },
  { permission: 'register', label: 'Register', detail: 'Register for activities and teams' },
  { permission: 'pay', label: 'Pay', detail: 'Pay for registrations and balances' },
  {
    permission: 'receive_messages',
    label: 'Receive messages',
    detail: 'Receive operational messages about this person',
  },
  {
    permission: 'complete_forms',
    label: 'Complete forms',
    detail: 'Sign forms and waivers',
  },
  { permission: 'collect', label: 'Collect', detail: 'Take the child home after a session' },
];

export function permissionLabel(permission: GrantPermission): string {
  return GRANT_PERMISSIONS.find((g) => g.permission === permission)?.label ?? permission;
}

/** "View, Register and Pay" in the SPK-IAM-003 order. */
export function listPermissions(permissions: readonly GrantPermission[]): string {
  const labels = GRANT_PERMISSIONS.filter((g) => permissions.includes(g.permission)).map(
    (g) => g.label,
  );
  if (labels.length === 0) return 'None';
  if (labels.length === 1) return labels[0] as string;
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/**
 * The permissions the screens speak of: collecting a child is left out while staff do not check who
 * collects (`supervised_pickup`, DEC-075), unless nothing else is held. The grant itself stays, so it
 * counts once they do.
 */
export function useSpokenPermissions(): (
  permissions: readonly GrantPermission[],
) => readonly GrantPermission[] {
  const pickup = useSupervisedPickup();
  return (permissions) => {
    const others = permissions.filter((p) => p !== 'collect');
    return pickup || others.length === 0 ? permissions : others;
  };
}

export function personDisplayName(person: Pick<Person, 'givenName' | 'familyName'>): string {
  return `${person.givenName} ${person.familyName}`.trim();
}

export type PersonNameState =
  | { status: 'loading' }
  | { status: 'ready'; name: string; kind: Person['kind'] }
  /** The API omitted the person: the viewer may not read them (e.g. a collect-only delegate). */
  | { status: 'unavailable' }
  | { status: 'error'; code: string };

/**
 * One person's display name through `GET /v1/person-names` (ID-02): the API names only people the
 * viewer may view and leaves the others out, which reads as "not available" (§4.10). The id never
 * appears on screen or in a log.
 */
export function usePersonName(personId: string): PersonNameState {
  const entry = usePersonNames([personId]).get(personId);
  switch (entry?.state) {
    case 'ready':
      return {
        status: 'ready',
        name: personDisplayName(entry.name),
        kind: entry.name.kind,
      };
    case 'unavailable':
      return { status: 'unavailable' };
    case 'error':
      return { status: 'error', code: entry.error.code };
    default:
      return { status: 'loading' };
  }
}

export function personNameText(state: PersonNameState): string {
  switch (state.status) {
    case 'ready':
      return state.name;
    case 'loading':
      return 'Loading name…';
    case 'unavailable':
      return 'Name not available to you';
    case 'error':
      return `Name could not be loaded (${state.code})`;
  }
}

/**
 * A date and time with its time zone, e.g. "Oct 27, 2026, 12:00 PM PDT". Invitations, claims,
 * grants and feeds belong to the organization, not to one facility: a screen passes the facility
 * zone the app knows (`useKnownFacilityZone`, SPK-SCHED-008), else the device's zone is used. The
 * zone is always named.
 */
export function formatDateTime(iso: string, zone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const options: Intl.DateTimeFormatOptions = {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  };
  if (zone) {
    try {
      return new Intl.DateTimeFormat(undefined, { ...options, timeZone: zone }).format(date);
    } catch {
      // RangeError for a zone the platform does not know: the device's zone, named, below.
    }
  }
  return new Intl.DateTimeFormat(undefined, options).format(date);
}
