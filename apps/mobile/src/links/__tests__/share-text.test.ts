/** SCR-C-23, SCR-C-31: a shared invitation also tells how to answer it when the link does not open. */
import { invitationMessage } from '../share-text';

const link = 'https://links.example.org/link/?to=team-invitation&id=1#token=abc';

describe('invitationMessage (SPK-IAM-004)', () => {
  it('gives the link first, then the way in with the address it was sent to', () => {
    expect(
      invitationMessage({ lead: 'You are invited to join FC Neon.', link, contact: 'sam@x.test' }),
    ).toBe(
      `You are invited to join FC Neon. Open this link to answer: ${link}\n\nIf it does not open, install the Sportspark app, sign in with sam@x.test, then open You and Invitations.`,
    );
  });

  it('sent from a browser, the way in is the site itself', () => {
    const site = 'https://play.example.org';
    expect(invitationMessage({ lead: 'Join us.', link, contact: 'sam@x.test', site })).toContain(
      `If it does not open, go to ${site}, sign in with sam@x.test, then open You and Invitations.`,
    );
  });

  it('names no address when the invitation was sent to a person', () => {
    expect(invitationMessage({ lead: 'Join us.', link, contact: null })).toContain(
      'install the Sportspark app, sign in, then open You and Invitations.',
    );
  });
});
