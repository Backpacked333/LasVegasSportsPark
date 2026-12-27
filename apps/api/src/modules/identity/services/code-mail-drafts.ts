import type { StaffRole } from '@sportspark/contracts';

/**
 * The words of the emails that carry a code (SPK-IAM-002, SPK-IAM-004, §4.14). Plain text; the code
 * is written as `{{code}}` and its link as `{{link}}`, which the sender fills in
 * (`CodeMailsService.take`). A child is never named: an email can be read by anyone at the address.
 */
export interface CodeMailText {
  subject: string;
  body: string;
}

const HOUR = 3_600_000;

/**
 * One line of somebody else's words, short, without anything that reads like a placeholder or that
 * a mail program would turn into a link: customers name themselves and their teams.
 */
function phrase(value: string, fallback: string): string {
  const line = value
    .replace(/[{}]/g, '')
    .replace(/[a-z][a-z0-9+.-]*:\/+/gi, '')
    .replace(/\.(?=[\p{L}\p{N}-]{2})/gu, '. ')
    .replace(/\s+/g, ' ')
    .trim();
  if (line === '') return fallback;
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * The link of an emailed invitation, in the customer app's two forms (`appLink` in
 * packages/api-client): on a web address the code stands after the `#`, which no server receives.
 * While the browser app is on, the link is its own; a phone with the app opens the app.
 */
export function appInvitationLink(
  invitationId: string,
  linkHost: string,
  browserApp: string | null = null,
): string {
  const query = `to=invitation&id=${invitationId}`;
  const site = browserApp ?? (linkHost === '' ? null : `https://${linkHost}`);
  return site === null
    ? `sportspark://link?${query}&token={{code}}`
    : `${site}/link/?${query}#token={{code}}`;
}

/** "for 3 more days", "for 5 more hours": right whenever the email is read soon after it is sent. */
export function validFor(now: Date, expiresAt: Date): string {
  // The mail is written a moment after its expiry was set: that moment never costs a whole day.
  const left = expiresAt.getTime() - now.getTime() + 60_000;
  const hours = Math.max(1, Math.floor(left / HOUR));
  if (hours < 48) return hours === 1 ? 'for 1 hour' : `for ${hours} hours`;
  return `for ${Math.floor(hours / 24)} days`;
}

/** How somebody gets to the app: with the browser app on, also without installing anything. */
const openTheApp = (browserApp: string | null | undefined): string =>
  browserApp ? `Open the app, or ${browserApp} in your browser` : 'Open the app';

export function staffInvitationText(input: {
  organizationName: string;
  invitedByName: string | null;
  recipientEmail: string;
  roles: readonly StaffRole[];
  validFor: string;
}): CodeMailText {
  const park = phrase(input.organizationName, 'the park');
  const inviter = input.invitedByName ? phrase(input.invitedByName, park) : park;
  const roles = input.roles.map((role) => role.replaceAll('_', ' ')).join(', ');
  return {
    subject: `Your staff access at ${park}`,
    body: [
      `${inviter} invited you to work in the staff site of ${park} (${roles}).`,
      `Open this link and sign in with ${input.recipientEmail}:`,
      '{{link}}',
      `The link works ${input.validFor}, once. If you did not expect this email, ignore it.`,
    ].join('\n\n'),
  };
}

export function claimText(input: {
  organizationName: string;
  kind: 'self' | 'guardian';
  recipientEmail: string;
  validFor: string;
  browserApp?: string | null;
}): CodeMailText {
  const park = phrase(input.organizationName, 'the park');
  const open = openTheApp(input.browserApp);
  return {
    subject: input.kind === 'self' ? `Your record at ${park}` : `Your child's record at ${park}`,
    body: [
      input.kind === 'self'
        ? `${park} keeps a record for you. This claim code links it to your own sign-in in the app:`
        : `${park} keeps a record for your child. This claim code adds it to your family in the app:`,
      '{{code}}',
      input.kind === 'self'
        ? `${open}, sign in, choose "I have a claim code" and enter it.`
        : `${open} and sign in with ${input.recipientEmail}. A new account asks for a claim code first; otherwise enter it under Family.`,
      `The code works ${input.validFor}, once. Do not pass it on. If you did not expect this email, ignore it.`,
    ].join('\n\n'),
  };
}

/**
 * The https address that opens the app at the invitations: the browser app while it is on, else the
 * page that says to install the app first; null without a public address (`PUBLIC_LINK_BASE_URL`).
 * Whoever is invited may never have seen the app.
 */
export function invitationsPage(
  publicLinkBase: string | undefined,
  browserApp: string | null = null,
): string | null {
  if (browserApp !== null) return `${browserApp}/link/?to=invitations`;
  return publicLinkBase ? `${publicLinkBase.replace(/\/+$/, '')}/v1/open?to=invitations` : null;
}

/** Needs no code: the invitation waits in the app for whoever signs in with this address. */
export function teamInvitationText(input: {
  organizationName: string;
  invitedByName: string | null;
  recipientEmail: string;
  subjectName: string;
  validFor: string;
  /** Where the app is opened from the email (`invitationsPage`). */
  page?: string | null;
}): CodeMailText {
  const park = phrase(input.organizationName, 'the park');
  const team = phrase(input.subjectName, 'a team');
  const inviter = input.invitedByName ? phrase(input.invitedByName, park) : park;
  return {
    subject: `${inviter} invited you to ${team}`,
    body: [
      `${inviter} invited you to join ${team} at ${park}.`,
      input.page
        ? `Open the app here, and sign in or create an account with ${input.recipientEmail}:`
        : `Open the app and sign in with ${input.recipientEmail}. The invitation is waiting under Teams, where you accept or decline it.`,
      ...(input.page
        ? [input.page, 'The invitation is waiting under Teams, where you accept or decline it.']
        : []),
      `It is open ${input.validFor}. If you did not expect this email, ignore it.`,
    ].join('\n\n'),
  };
}

export function bookingRosterInvitationText(input: {
  organizationName: string;
  invitedByName: string | null;
  invitationId: string;
  validFor: string;
  browserApp?: string | null;
}): CodeMailText {
  const park = phrase(input.organizationName, 'the park');
  const inviter = input.invitedByName ? phrase(input.invitedByName, park) : park;
  return {
    subject: `${inviter} invited you to a rental at ${park}`,
    body: [
      `${inviter} invited you to join a rental at ${park}. This is your invitation code:`,
      // The form the app reads: `<invitation>.<code>`.
      `${input.invitationId}.{{code}}`,
      `${openTheApp(input.browserApp)}, go to Rentals and parties, then Roster invitations, and enter the code. You see the rental before you answer.`,
      `The code works ${input.validFor}. If you did not expect this email, ignore it.`,
    ].join('\n\n'),
  };
}

export function personInvitationText(input: {
  organizationName: string;
  invitedByName: string | null;
  recipientEmail: string;
  validFor: string;
  browserApp?: string | null;
}): CodeMailText {
  const park = phrase(input.organizationName, 'the park');
  const inviter = input.invitedByName ? phrase(input.invitedByName, park) : park;
  return {
    subject: `An invitation to help a family at ${park}`,
    body: [
      `${inviter} invited you to act for someone in their family at ${park}. The app shows what you would be allowed to do before you accept.`,
      ...(input.browserApp
        ? [`Open this link and sign in with ${input.recipientEmail}:`, '{{link}}']
        : [
            `On the phone with the app, sign in with ${input.recipientEmail} and open this link:`,
            '{{link}}',
            'If the link does not open by itself, copy it and paste it in the app where it asks for a claim code.',
          ]),
      `The link works ${input.validFor}, once. If you did not expect this email, ignore it.`,
    ].join('\n\n'),
  };
}

/**
 * §4.14: the email that says a request to delete or copy data is finished. It carries no code and
 * no name; what stays, and until when, is said in it because the account is gone. After one child's
 * record the parent's own account and address stay, and the email says so.
 */
export function privacyRequestFinishedText(input: {
  organizationName: string;
  outcome:
    | {
        kind: 'deleted';
        who: 'account' | 'child';
        paymentsKeptUntil: string;
        formsKeptUntil: string;
      }
    | { kind: 'copied' | 'declined' };
  answer: string | null;
}): CodeMailText {
  const park = phrase(input.organizationName, 'the park');
  if (input.outcome.kind !== 'deleted') {
    return {
      subject: `Your request to ${park}`,
      body: [
        input.outcome.kind === 'copied'
          ? `You asked ${park} for a copy of your data. This is our answer:`
          : `We could not do what you asked with your data at ${park}.`,
        ...(input.answer ? ['', input.answer.replace(/[{}]/g, '')] : []),
      ].join('\n'),
    };
  }
  const kept = `We keep the payment records until ${input.outcome.paymentsKeptUntil}, and signed waivers and incident reports until ${input.outcome.formsKeptUntil}.`;
  if (input.outcome.who === 'child') {
    return {
      subject: `Your child's record at ${park} is deleted`,
      body: [
        `You asked ${park} to delete your child's record. That is done.`,
        '',
        "The child's name, birth date and care notes are removed, and what was written about the child. Your own account stays as it was.",
        '',
        kept,
      ].join('\n'),
    };
  }
  return {
    subject: `Your data at ${park} is deleted`,
    body: [
      `You asked ${park} to delete your data. That is done.`,
      '',
      'Your names, contact details, care notes and messages are removed. You can no longer sign in.',
      '',
      kept,
      '',
      'This email address is removed from our records once this email is sent.',
    ].join('\n'),
  };
}
