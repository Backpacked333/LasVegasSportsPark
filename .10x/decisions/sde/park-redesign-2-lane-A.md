# SDE: park-redesign-2, lane A (messaging)

Feature: `park-redesign-2` · Amendment PA-12 · Requirement SPK-COMMS-010 (**Proposed**) ·
Capability `coach_messaging` (DEC-108; safeguarding and retention DEC-109; limits DEC-110).
Unused from the lane's ranges: PA-13, DEC-111, migrations 1075 and 1076.

## What was built

- **API (communications module, `threads/`):** direct conversations (one adult, a team's coaches,
  one participant) and one team thread per team entry. Routes: `GET /v1/me/message-threads`,
  `GET /v1/message-contexts`, `POST /v1/message-threads` (find or create),
  `GET /v1/message-threads/{id}`, `GET`/`POST /v1/message-threads/{id}/messages`, `POST .../read`,
  `POST .../messages/{messageId}/withdraw`, `POST /v1/message-thread-reviews`. Actions
  `communications.message_coach`, `communications.coach_team_messages`,
  `communications.review_message_threads`. Events `communications.thread_message_posted` and
  `communications.thread_message_withdrawn`; handler `communications.notify_thread_message`
  composes a protected operational `thread_message` notice (no text, no names).
- **Parent app:** M 4d (`MessageCoachScreen`), Team chat (`TeamChatScreen`), a conversation opened
  from its notice (`ThreadScreen`, `/messages/thread/[id]`), shared pieces in
  `src/features/messages/` (`ThreadView`, `useOutgoing`). Game day offers Team chat while the
  switch is on.
- **Staff app:** the coach workspace's Messages (`TeamMessagesScreen`).
- **Demo:** `apps/api/src/dev/demo/coach-messages.ts`.

## Decisions taken here (each is a proposed default behind the switch)

- One capability, not two: a parent's private answer to a team post is a message in the family's
  own conversation, so the two kinds of thread cannot be accepted separately.
- The coach side is whoever holds captain or co-captain on the team entry at the clock, read
  through competition's port; never stored, never taken from the request. A coach who leaves loses
  access at once; the next coach inherits the team's conversations.
- The family side is the adult who opened the conversation, while they hold `receive_messages`
  over the participant (or are the participant). A second guardian does not read it. A child's
  account never writes. Posting stops when the participant leaves the roster; history stays.
- The notice carries no message text and no person's name; marking the conversation read marks
  its in-app notices read, so the inbox badge follows.
- Sends are not undone: the parent app shows Sending / Not sent with Try again under the same
  idempotency key, and offers Withdraw instead.
- Rate limits count rows of `thread_messages` (the kernel rate limiter is not exported and was
  not touched).

## Deviations and limits

- **Class and camp coaches are not parties.** Only a team entry is a context. A workforce
  assignment on a fixture does not say which side the coach is on, and communications cannot
  import workforce (workforce imports communications). `context_type` exists in the schema and
  contract so a session context can be added with a port that workforce and enrollment implement.
- **Polls are not built.** "Text them" stays a pending decision (DEC-020, DEC-062).
- **No screen for the safeguarding review**; the command exists and is tested.
- **No push, email or text for a new message** beyond what the organization's channel
  preferences already do for an operational notice; the screens re-read every 20 s while open.
- **A coach's list of conversations is in the staff app only.** In the parent app a person on the
  coach side (an adult team's captain) opens a conversation from its notice.
- The existing Game day test asserted a disabled "Team chat" with a "Proposed" tag; it now asserts
  that the control is absent while the switch is off and works while it is on. The staff test of
  the old proposed mock was replaced the same way. `PROPOSED.teamChat` was removed.

## Debt

- Person merges are not followed for the person ids on threads, messages and cursors.
- The text of a posted message is in the idempotency store until its sweep (the post's response
  echoes the message); the safeguarding transcript is withheld from that store.
- The parent app keeps messages on their way in memory only: leaving the screen while one is
  "Not sent" drops it.
- `GET .../messages` returns at most 200 messages; the screens do not page further back.
- The worktree branch was cut from `main`; it was fast-forwarded to `claude/sweet-cray-b1ffp3`
  (the first pass and the plan) before any work.

## Not verified

Nothing was run on a phone, a tablet or against PostgreSQL in this lane (the suite ran on the
in-process database). The demo was looked at in a browser at 390×844 (parent M 4d, Team chat,
Game day; coach Messages list, a family's conversation, the team's thread); a browser render is
not native or facility acceptance. In demo mode the composer keeps clear of the demo banner by a
fixed amount (`DEMO_BANNER_ROOM` in `ThreadView.tsx`).
