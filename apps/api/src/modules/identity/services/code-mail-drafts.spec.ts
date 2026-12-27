/**
 * What the park's own emails may carry of somebody else's words (SPK-IAM-004, §4.14): a customer
 * names themselves and their team, and anybody may be invited, so a name never becomes a link.
 */
import { describe, expect, it } from 'vitest';
import {
  appInvitationLink,
  bookingRosterInvitationText,
  claimText,
  invitationsPage,
  personInvitationText,
  privacyRequestFinishedText,
  teamInvitationText,
  validFor,
} from './code-mail-drafts';

const common = {
  organizationName: 'Sample Park',
  recipientEmail: 'someone@example.test',
  validFor: 'for 3 days',
};
/** What a mail program turns into a link. */
const LINK = /https?:\/\/|www\.\S|[\p{L}\p{N}-]\.[\p{L}]{2,}/iu;
/** The address the reader is told to sign in with, which is their own. */
const withoutOwnAddress = (text: { subject: string; body: string }) =>
  `${text.subject}\n${text.body}`.replaceAll(common.recipientEmail, '').replaceAll('{{link}}', '');

describe('the email that a deletion is done (§4.14)', () => {
  const finished = (who: 'account' | 'child') =>
    privacyRequestFinishedText({
      organizationName: 'Sample Park',
      outcome: {
        kind: 'deleted',
        who,
        paymentsKeptUntil: '2033-11-05',
        formsKeptUntil: '2037-04-02',
      },
      answer: null,
    });

  it('a whole account: the sign-in and this address are gone', () => {
    const { subject, body } = finished('account');
    expect(subject).toBe('Your data at Sample Park is deleted');
    expect(body).toContain('You can no longer sign in');
    expect(body).toContain('payment records until 2033-11-05');
  });

  it("one child's record: the parent's own account and address stay, and the email says so", () => {
    const { subject, body } = finished('child');
    expect(subject).toBe("Your child's record at Sample Park is deleted");
    expect(body).toContain('Your own account stays');
    expect(body).not.toContain('no longer sign in');
    expect(body).not.toContain('This email address');
  });
});

describe('emailed invitations (SPK-IAM-004, §4.14)', () => {
  const bait = 'Prize at https://evil.example/win or www.evil.example';

  it('§4.14: a customer’s name or team name with an address in it is no link in the park’s email', () => {
    const mails = [
      teamInvitationText({ ...common, invitedByName: bait, subjectName: bait }),
      personInvitationText({ ...common, invitedByName: bait }),
      bookingRosterInvitationText({
        ...common,
        invitedByName: bait,
        invitationId: '01a2a567-aa7b-7b35-9b45-7758a223a68c',
      }),
    ];
    for (const mail of mails) {
      expect(withoutOwnAddress(mail).replace(/[0-9a-f-]{36}\.\{\{code\}\}/, '')).not.toMatch(LINK);
    }
  });

  it('keeps ordinary names as they are written', () => {
    const { subject } = teamInvitationText({
      ...common,
      invitedByName: 'Dr. J. O’Neil-Smith',
      subjectName: 'F.C. Hawks U12',
    });
    expect(subject).toBe('Dr. J. O’Neil-Smith invited you to F.C. Hawks U12');
  });

  it('SPK-CAP-001: a team invitation leads to the page that opens the app, or says to install it', () => {
    expect(invitationsPage(undefined)).toBeNull();
    const page = invitationsPage('https://park.example.test/');
    expect(page).toBe('https://park.example.test/v1/open?to=invitations');
    const names = { ...common, invitedByName: 'Casey Captain', subjectName: 'Desert Foxes' };
    expect(teamInvitationText({ ...names, page }).body).toContain(
      `create an account with ${common.recipientEmail}:\n\n${page}\n\n`,
    );
    expect(teamInvitationText({ ...names, page: null }).body).toContain('Open the app and sign in');
  });

  it('SCR-C-39: the link is a web address where the app has a link host, with the code after the #', () => {
    const id = '01a2a567-aa7b-7b35-9b45-7758a223a68c';
    expect(appInvitationLink(id, 'links.example.org')).toBe(
      `https://links.example.org/link/?to=invitation&id=${id}#token={{code}}`,
    );
    expect(appInvitationLink(id, '')).toBe(
      `sportspark://link?to=invitation&id=${id}&token={{code}}`,
    );
  });

  it('SPK-UX-001, PA-23: while the browser app is on, every email says how to begin without the app', () => {
    const browserApp = 'https://play.example.test';
    const id = '01a2a567-aa7b-7b35-9b45-7758a223a68c';
    const names = { ...common, invitedByName: 'Casey Captain', browserApp };
    // Its own address, whatever link host is set: the code stays after the #.
    expect(appInvitationLink(id, 'links.example.org', browserApp)).toBe(
      `${browserApp}/link/?to=invitation&id=${id}#token={{code}}`,
    );
    expect(invitationsPage('https://api.example.test', browserApp)).toBe(
      `${browserApp}/link/?to=invitations`,
    );
    const family = personInvitationText(names).body;
    expect(family).toContain('Open this link and sign in with someone@example.test:\n\n{{link}}');
    expect(family).not.toContain('On the phone with the app');
    for (const mail of [
      claimText({ ...names, kind: 'self' }),
      claimText({ ...names, kind: 'guardian' }),
      bookingRosterInvitationText({ ...names, invitationId: id }),
    ]) {
      expect(mail.body).toContain(`Open the app, or ${browserApp} in your browser`);
    }
  });

  it('SPK-IAM-004: a mail written a moment after the invitation says the days the app shows, not one less', () => {
    const made = new Date('2026-11-01T17:00:00.000Z');
    const written = new Date(made.getTime() + 40);
    const after = (hours: number) => new Date(made.getTime() + hours * 3_600_000);
    expect(validFor(written, after(72))).toBe('for 3 days');
    expect(validFor(written, after(24))).toBe('for 24 hours');
    expect(validFor(new Date(made.getTime() + 3_600_000), after(72))).toBe('for 2 days');
  });
});
