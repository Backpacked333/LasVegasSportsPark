import { Inject, Injectable } from '@nestjs/common';
import {
  type MessageThreadReview,
  type Principal,
  type ReviewMessageThreadsInput,
} from '@sportspark/contracts';
import { AuditWriter, AuthorizationService, CLOCK, UnitOfWork, type Clock } from '../../../kernel';
import { CommunicationsActions } from '../communications.actions';
import { iso, organizationOf } from '../communications.shared';
import { ThreadParties } from './thread-parties';

/**
 * Safeguarding review of messages between families and coaches (SPK-COMMS-010, proposed amendment
 * PA-12; who reviews and for how long messages are kept is DEC-109). The named staff roles
 * (`communications.review_message_threads`) read the threads of one team, optionally only those
 * about one participant, with the original text of withdrawn messages. A reason is required, and
 * every thread read is one audit record naming the reader, the reason and the thread (never the
 * text), written in the same transaction as the read; a review that finds no thread is audited
 * too. Coaches and families are not told of a review.
 */
@Injectable()
export class MessageThreadReviewsService {
  constructor(
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly parties: ThreadParties,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async review(
    principal: Principal,
    input: ReviewMessageThreadsInput,
    correlationId: string | null,
  ): Promise<MessageThreadReview> {
    const organizationId = organizationOf(principal);
    return this.uow.run(async ({ trx }) => {
      await this.authorization.require(principal, CommunicationsActions.reviewMessageThreads, {
        type: 'message_thread',
        organizationId,
      });
      const entry = await this.parties.findTeam(organizationId, input.contextId, trx);
      let q = trx
        .selectFrom('message_threads')
        .selectAll()
        .where('organization_id', '=', organizationId)
        .where('context_type', '=', input.contextType)
        .where('context_id', '=', input.contextId)
        .orderBy('created_at')
        .orderBy('id');
      if (input.subjectPersonId) {
        const subjectPersonId = input.subjectPersonId;
        q = q.where((eb) =>
          eb.or([eb('kind', '=', 'team'), eb('subject_person_id', '=', subjectPersonId)]),
        );
      }
      const threads = await q.execute();
      const out: MessageThreadReview['threads'] = [];
      for (const thread of threads) {
        const messages = await trx
          .selectFrom('thread_messages')
          .selectAll()
          .where('organization_id', '=', organizationId)
          .where('thread_id', '=', thread.id)
          .orderBy('seq')
          .execute();
        const withdrawals =
          messages.length > 0
            ? await trx
                .selectFrom('thread_message_withdrawals')
                .selectAll()
                .where('organization_id', '=', organizationId)
                .where(
                  'message_id',
                  'in',
                  messages.map((m) => m.id),
                )
                .execute()
            : [];
        const names = await this.parties.names(
          organizationId,
          [
            ...messages.map((m) => m.author_person_id),
            ...withdrawals.map((w) => w.withdrawn_by_person_id),
            ...(thread.customer_person_id ? [thread.customer_person_id] : []),
            ...(thread.subject_person_id ? [thread.subject_person_id] : []),
          ],
          trx,
        );
        const named = (personId: string) => ({
          personId,
          displayName: names.get(personId) ?? 'Someone',
        });
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: CommunicationsActions.reviewMessageThreads.id,
          targetType: 'message_thread',
          targetId: thread.id,
          reason: input.reason,
          correlationId,
          details: {
            operation: 'review',
            kind: thread.kind,
            contextType: thread.context_type,
            contextId: thread.context_id,
            messages: messages.length,
            withdrawn: withdrawals.length,
          },
        });
        out.push({
          id: thread.id,
          kind: thread.kind,
          contextType: thread.context_type,
          contextId: thread.context_id,
          contextName: entry?.teamName ?? 'Team',
          family: thread.customer_person_id ? named(thread.customer_person_id) : null,
          subject: thread.subject_person_id ? named(thread.subject_person_id) : null,
          messages: messages.map((m) => {
            const withdrawal = withdrawals.find((w) => w.message_id === m.id);
            return {
              id: m.id,
              seq: m.seq,
              authorSide: m.author_side,
              author: named(m.author_person_id),
              body: m.body,
              about: m.about_type && m.about_id ? { type: m.about_type, id: m.about_id } : null,
              replyToMessageId: m.reply_to_message_id,
              withdrawal: withdrawal
                ? {
                    at: iso(withdrawal.created_at),
                    by: named(withdrawal.withdrawn_by_person_id),
                    reason: withdrawal.reason,
                  }
                : null,
              createdAt: iso(m.created_at),
            };
          }),
          createdAt: iso(thread.created_at),
        });
      }
      if (threads.length === 0) {
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: CommunicationsActions.reviewMessageThreads.id,
          targetType: input.contextType,
          targetId: input.contextId,
          reason: input.reason,
          correlationId,
          details: { operation: 'review', threads: 0 },
        });
      }
      return { threads: out, reviewedAt: iso(this.clock.now()) };
    });
  }
}
