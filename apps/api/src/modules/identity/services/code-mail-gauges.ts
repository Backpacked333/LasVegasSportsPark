import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Db } from '@sportspark/db';
import { sql } from 'kysely';
import { CLOCK, DATABASE, ModuleGauges, type Clock } from '../../../kernel';
import { CodeMailsService, NOT_TAKEN } from './code-mails.service';

const LOOK_BACK_MS = 7 * 86_400_000;

/**
 * Whether the emails with invitation and claim codes go out (SPK-IAM-004, §5.11), for the health
 * watch: somebody stands at the desk waiting for one. An age and a count; never an address, a code
 * or whose invitation it is.
 */
@Injectable()
export class CodeMailGauges implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly gauges: ModuleGauges,
    private readonly mails: CodeMailsService,
  ) {}

  onModuleInit(): void {
    this.gauges.register({
      name: 'sportspark_code_mails_oldest_waiting_seconds',
      help: 'Age of the oldest email with an invitation code that is still to be sent (0 when none)',
      read: async () => [{ value: await this.oldestWaitingSeconds() }],
    });
    this.gauges.register({
      name: 'sportspark_code_mails_refused_in_a_row',
      help: 'Emails with an invitation code the provider did not take since the last one it took',
      read: async () => [{ value: await this.refused() }],
    });
  }

  /** An email whose invitation has ended is not sent any more, so nobody waits for it. */
  private async oldestWaitingSeconds(): Promise<number> {
    const now = this.clock.now();
    const row = await this.db
      .selectFrom('identity_code_mails')
      .select((eb) => eb.fn.min('created_at').as('oldest'))
      .where('status', 'in', ['queued', 'sending'])
      .where('expires_at', '>', now)
      .executeTakeFirst();
    if (!row?.oldest) return 0;
    return Math.max(0, Math.round((now.getTime() - new Date(row.oldest).getTime()) / 1000));
  }

  /** None once email is switched off: nothing is handed over that could be taken again. */
  private async refused(): Promise<number> {
    if (!this.mails.available()) return 0;
    const since = new Date(this.clock.now().getTime() - LOOK_BACK_MS);
    const { rows } = await sql<{ count: string }>`
      select count(*) as count from identity_code_mails
      where created_at > ${since} and sent_at is null and starts_with(failure, ${NOT_TAKEN})
        and created_at > coalesce(
          (select max(created_at) from identity_code_mails
           where created_at > ${since} and sent_at is not null),
          ${since}
        )
    `.execute(this.db);
    return Number(rows[0]?.count ?? 0);
  }
}
