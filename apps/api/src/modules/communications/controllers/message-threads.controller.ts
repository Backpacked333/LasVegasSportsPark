import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import {
  MarkThreadReadBody,
  MessageContextsQuery,
  MyMessageThreadsQuery,
  OpenMessageThreadBody,
  PostThreadMessageBody,
  ReviewMessageThreadsBody,
  ThreadMessageParams,
  ThreadMessagesQuery,
  WithdrawThreadMessageBody,
  z,
  type MessageContextList,
  type MessageThread,
  type MessageThreadReview,
  type MyMessageThreads,
  type Principal,
  type ThreadMessage,
  type ThreadMessageList,
} from '@sportspark/contracts';
import {
  CurrentPrincipal,
  Idempotent,
  NoRecordAuthority,
  ZodBody,
  ZodParams,
  ZodQuery,
} from '../../../kernel';
import { MessageThreadReviewsService } from '../threads/message-thread-reviews.service';
import { MessageThreadsService } from '../threads/message-threads.service';
import { CorrelationId } from './correlation.decorator';

const IdParams = z.object({ id: z.uuid() });
type MessageParams = z.infer<typeof ThreadMessageParams>;

/** Threads and their messages are no §5.3 record category of any system. */
const NOT_A_RECORD = 'Message threads and their messages are not a §5.3 record category';

/**
 * Messages between a family and a coach through the park, and the team thread (SPK-COMMS-010,
 * proposed amendment PA-12; capability `coach_messaging`, DEC-108 pending). Opening a thread and
 * writing a message need the capability; every read, marking read, withdrawing a message and the
 * safeguarding review never do.
 */
@Controller()
export class MessageThreadsController {
  constructor(
    private readonly threads: MessageThreadsService,
    private readonly reviews: MessageThreadReviewsService,
  ) {}

  @Get('me/message-threads')
  listMine(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(MyMessageThreadsQuery) query: MyMessageThreadsQuery,
  ): Promise<MyMessageThreads> {
    return this.threads.listMine(principal, query);
  }

  @Get('message-contexts')
  contexts(
    @CurrentPrincipal() principal: Principal,
    @ZodQuery(MessageContextsQuery) query: MessageContextsQuery,
  ): Promise<MessageContextList> {
    return this.threads.contexts(principal, query);
  }

  @Post('message-threads')
  @HttpCode(200)
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  open(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(OpenMessageThreadBody) body: z.infer<typeof OpenMessageThreadBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<MessageThread> {
    return this.threads.open(principal, body, correlationId);
  }

  @Get('message-threads/:id')
  get(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
  ): Promise<MessageThread> {
    return this.threads.get(principal, params.id);
  }

  @Get('message-threads/:id/messages')
  messages(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodQuery(ThreadMessagesQuery) query: ThreadMessagesQuery,
  ): Promise<ThreadMessageList> {
    return this.threads.messages(principal, params.id, query);
  }

  @Post('message-threads/:id/messages')
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  post(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(PostThreadMessageBody) body: z.infer<typeof PostThreadMessageBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<ThreadMessage> {
    return this.threads.post(principal, params.id, body, correlationId);
  }

  @Post('message-threads/:id/read')
  @HttpCode(200)
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  markRead(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(IdParams) params: z.infer<typeof IdParams>,
    @ZodBody(MarkThreadReadBody) body: z.infer<typeof MarkThreadReadBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<MessageThread> {
    return this.threads.markRead(principal, params.id, body, correlationId);
  }

  @Post('message-threads/:id/messages/:messageId/withdraw')
  @HttpCode(200)
  @Idempotent()
  @NoRecordAuthority(NOT_A_RECORD)
  withdraw(
    @CurrentPrincipal() principal: Principal,
    @ZodParams(ThreadMessageParams) params: MessageParams,
    @ZodBody(WithdrawThreadMessageBody) body: z.infer<typeof WithdrawThreadMessageBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<ThreadMessage> {
    return this.threads.withdraw(principal, params.id, params.messageId, body, correlationId);
  }

  @Post('message-thread-reviews')
  @HttpCode(200)
  // §4.14: the transcript is never stored with the idempotency key. A replay answers
  // IDEMPOTENCY_SECRET_WITHHELD, so every reading is a new, audited review.
  @Idempotent({ withhold: ['threads'] })
  @NoRecordAuthority(NOT_A_RECORD)
  review(
    @CurrentPrincipal() principal: Principal,
    @ZodBody(ReviewMessageThreadsBody) body: z.infer<typeof ReviewMessageThreadsBody>,
    @CorrelationId() correlationId: string | null,
  ): Promise<MessageThreadReview> {
    return this.reviews.review(principal, body, correlationId);
  }
}
