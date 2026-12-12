import { Injectable } from '@nestjs/common';
import { systemPrincipal, type DomainEvent, type EventPayload } from '@sportspark/contracts';
import type { Trx } from '../../../kernel';
import type { ThreadMessagePosted } from '../communications.events';
import { noticeTitle } from '../communications.shared';
import { NotificationsService } from '../services/notifications.service';
import { ThreadParties } from './thread-parties';

type PostedPayload = EventPayload<typeof ThreadMessagePosted>;

/** The actor communications composes these notices as (an audit label, no authority). */
const ACTOR = 'communications.thread_notices';

/**
 * SPK-COMMS-010 (proposed amendment PA-12): how a new message reaches the other side. One
 * handler, `communications.notify_thread_message`, on this module's own
 * `communications.thread_message_posted`, composes an ordinary operational `thread_message`
 * notice through the notice pipeline, so the in-app inbox and its unread badge carry it and each
 * person's channel preferences apply. Push, email and text leave only on channels the operator
 * has approved and configured (DEC-020, DEC-062 pending): nothing here chooses a channel.
 *
 * - The notice never holds the message's text or a participant's name: it names the team and says
 *   where to read (a notice may leave on a lock screen or an email subject).
 * - It is protected: the recipients are subject persons re-checked before dispatch (the coaches at
 *   the clock; the adult of the direct thread; for a team post the team's participants, whose
 *   guardians hear through `receive_messages`).
 * - A direct thread composes one notice per run of unread messages: while the other side has not
 *   read the earlier message of the same run, a further message adds none.
 * - Keyed on the source event id: a replay composes nothing.
 */
@Injectable()
export class ThreadNotices {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly parties: ThreadParties,
  ) {}

  async onMessagePosted(trx: Trx, event: DomainEvent<PostedPayload>): Promise<void> {
    const payload = event.payload;
    const organizationId = event.organizationId;
    const already = await trx
      .selectFrom('notifications')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('source_event_id', '=', event.id)
      .executeTakeFirst();
    if (already) return;
    const thread = await trx
      .selectFrom('message_threads')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('id', '=', payload.threadId)
      .executeTakeFirst();
    if (!thread) return;
    const entry = await this.parties.findTeam(organizationId, thread.context_id, trx);
    const team = entry?.teamName ?? 'your team';

    let subjects: string[];
    let body: string;
    if (thread.kind === 'team') {
      subjects = (await this.parties.participantsOf(organizationId, thread.context_id, trx)).filter(
        (personId) => personId !== payload.authorPersonId,
      );
      body = `The coach of ${team} posted to the team. Open Team chat to read it.`;
    } else {
      const otherSide = payload.authorSide === 'family' ? 'coach' : 'family';
      const cursor = await trx
        .selectFrom('thread_read_cursors')
        .select((eb) => eb.fn.max('read_through_seq').as('seq'))
        .where('organization_id', '=', organizationId)
        .where('thread_id', '=', thread.id)
        .where('side', '=', otherSide)
        .executeTakeFirst();
      const earlier = await trx
        .selectFrom('thread_messages')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('thread_id', '=', thread.id)
        .where('author_side', '=', payload.authorSide)
        .where('seq', '>', Number(cursor?.seq ?? 0))
        .where('seq', '<', payload.seq)
        .limit(1)
        .executeTakeFirst();
      // The other side already has an unread notice for this run of messages.
      if (earlier) return;
      if (payload.authorSide === 'family') {
        subjects = (await this.parties.coachesOf(organizationId, thread.context_id, trx)).filter(
          (personId) => personId !== payload.authorPersonId,
        );
        body = `A family of ${team} wrote to you. Open Messages to read and answer.`;
      } else {
        subjects = thread.customer_person_id ? [thread.customer_person_id] : [];
        body = `The coach of ${team} wrote to you. Open the conversation to read and answer.`;
      }
    }
    if (subjects.length === 0) return;
    await this.notifications.composeAndQueueIn(trx, systemPrincipal(organizationId, ACTOR), {
      kind: 'thread_message',
      category: 'operational',
      subject: { type: 'message_thread', id: thread.id },
      audience: { subjectPersonIds: subjects },
      title: noticeTitle('New message: ', team),
      body,
      detailsAfter: {
        threadId: thread.id,
        threadKind: thread.kind,
        teamEntryId: thread.context_id,
        messageId: payload.messageId,
      },
      protected: true,
      sourceEventId: event.id,
      correlationId: event.correlationId,
    });
  }
}
