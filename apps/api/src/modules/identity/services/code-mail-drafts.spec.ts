/**
 * What the park's own emails may carry of somebody else's words (SPK-IAM-004, §4.14): a customer
 * names themselves and their team, and anybody may be invited, so a name never becomes a link.
 */
import { describe, expect, it } from 'vitest';
import {
  appInvitationLink,
  bookingRosterInvitationText,
  personInvitationText,
  teamInvitationText,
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

  it('SCR-C-39: the link is a web address where the app has a link host, with the code after the #', () => {
    const id = '01a2a567-aa7b-7b35-9b45-7758a223a68c';
    expect(appInvitationLink(id, 'links.example.org')).toBe(
      `https://links.example.org/link/?to=invitation&id=${id}#token={{code}}`,
    );
    expect(appInvitationLink(id, '')).toBe(
      `sportspark://link?to=invitation&id=${id}&token={{code}}`,
    );
  });
});
