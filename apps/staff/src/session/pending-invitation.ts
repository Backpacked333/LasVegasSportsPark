/**
 * A staff invitation on its way through sign-in (SPK-IAM-004, §4.14). The link an administrator
 * hands over is `<staff site>/accept-invitation#id=…&token=…`: the code sits in the fragment, which
 * a browser never sends to a server, so it reaches no access log. The page reads it, takes it out
 * of the address bar at once and keeps it in this tab (`sessionStorage`) while the person is at the
 * identity provider. It is removed when it was accepted or can no longer be used; it is worth
 * nothing to anybody else, since only the invited address can accept it.
 */
export const ACCEPT_INVITATION_PATH = '/accept-invitation';
export const PENDING_INVITATION_KEY = 'sportspark.staff.invitation';

export interface PendingInvitation {
  id: string;
  token: string;
}

const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
/** The codes the API issues are 43 characters; anything this short is no code. */
const TOKEN = /[A-Za-z0-9_-]{40,512}/g;

/** The link an administrator hands to the person they invited. */
export function staffInvitationLink(invitation: PendingInvitation, origin: string): string {
  const fragment = new URLSearchParams({ id: invitation.id, token: invitation.token });
  return `${origin}${ACCEPT_INVITATION_PATH}#${fragment.toString()}`;
}

/** Reads a whole link, its fragment, or a pasted message that holds the reference and the code. */
export function parseStaffInvitation(text: string): PendingInvitation | null {
  const id = ID.exec(text)?.[0].toLowerCase();
  if (!id) return null;
  const named = /[#&?]token=([A-Za-z0-9_-]{16,512})/.exec(text)?.[1];
  const rest = text.replace(new RegExp(ID, 'gi'), ' ');
  const token = named ?? rest.match(TOKEN)?.at(-1);
  return token ? { id, token } : null;
}

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

function tabStorage(): Store | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null; // storage is blocked in this browser: the code lives only in the open page
  }
}

export function loadPendingInvitation(
  store: Store | null = tabStorage(),
): PendingInvitation | null {
  try {
    return parseStaffInvitation(store?.getItem(PENDING_INVITATION_KEY) ?? '');
  } catch {
    return null;
  }
}

export function savePendingInvitation(
  invitation: PendingInvitation | null,
  store: Store | null = tabStorage(),
): void {
  try {
    if (!invitation) store?.removeItem(PENDING_INVITATION_KEY);
    else {
      const { id, token } = invitation;
      store?.setItem(PENDING_INVITATION_KEY, `#id=${id}&token=${token}`);
    }
  } catch {
    // Full or blocked storage: the person opens the link again after signing in.
  }
}
