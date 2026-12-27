import { emptyDraft, readDraft, saveDraft } from '../../features/register/draft';
import { personalMemoryFollowsSession } from '../personal-memory';

const NOW = new Date('2026-12-27T18:00:00Z');
const kept = () => readDraft('class', NOW) !== null;
const choose = () => saveDraft({ ...emptyDraft('class'), personIds: ['a-child'] }, NOW);

describe('what is remembered about a person (§4.13, §4.14)', () => {
  afterEach(() => personalMemoryFollowsSession(null));

  it('goes when they sign out, and when somebody else signs in after an expiry', () => {
    personalMemoryFollowsSession({ accountId: 'nora' });
    choose();
    personalMemoryFollowsSession(null);
    expect(kept()).toBe(false);

    personalMemoryFollowsSession({ accountId: 'nora' });
    choose();
    // An expiry is not reported; the next thing known is who signed in.
    personalMemoryFollowsSession({ accountId: 'omar' });
    expect(kept()).toBe(false);
  });

  it('stays for the same person after an expiry, and for whoever signs in first', () => {
    choose();
    personalMemoryFollowsSession({ accountId: 'nora' });
    expect(kept()).toBe(true);
    personalMemoryFollowsSession({ accountId: 'nora' });
    expect(kept()).toBe(true);
  });

  it('does not stay with a session that names nobody', () => {
    personalMemoryFollowsSession({ accountId: 'nora' });
    choose();
    personalMemoryFollowsSession({ accountId: null });
    expect(kept()).toBe(false);
  });
});
