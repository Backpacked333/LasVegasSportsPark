/**
 * What a shared invitation says (SCR-C-23, SCR-C-31, SPK-IAM-004): the link first, then the way in
 * for somebody whose link does not open, which is also the way in for somebody without the app. The
 * invitation is on its recipient's own list as soon as they sign in with the address it was sent
 * to, so the message names that address; it names nobody else (§4.14). Sent from a browser, the way
 * in is this site itself.
 */
export function invitationMessage({
  lead,
  link,
  contact,
  site = null,
}: {
  lead: string;
  link: string;
  /** The email or phone the invitation was sent to; null when it names a person instead. */
  contact: string | null;
  /** The app's own web address, when it was sent from a browser. */
  site?: string | null;
}): string {
  const signIn = contact ? `sign in with ${contact}` : 'sign in';
  const wayIn = site ? `go to ${site}` : 'install the Sportspark app';
  return `${lead} Open this link to answer: ${link}\n\nIf it does not open, ${wayIn}, ${signIn}, then open You and Invitations.`;
}
