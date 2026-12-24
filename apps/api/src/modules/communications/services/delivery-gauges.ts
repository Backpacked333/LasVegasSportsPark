import { Inject, Injectable, type OnModuleInit } from '@nestjs/common';
import type { Db } from '@sportspark/db';
import { sql } from 'kysely';
import { CLOCK, DATABASE, ModuleGauges, type Clock, type GaugeSample } from '../../../kernel';
import { CHANNEL_PROVIDERS, type ChannelProviderPort } from '../ports';
import { PUSH_CREDENTIAL_PROBLEMS } from '../providers/expo-push.provider';

/** Older refusals say nothing about today; a channel nobody uses any more falls silent. */
const LOOK_BACK_MS = 7 * 86_400_000;

/**
 * Whether the email, push and text services still take messages from us (SPK-COMMS-004, §5.11), for
 * the health watch: a wrong or withdrawn key, a sending address that is not verified, or a service
 * that stayed away through every try. Such a failure is never the family's address (`NO_ADDRESS`)
 * or the message (`PROVIDER_REJECTED`), and it repeats for everybody until somebody acts.
 *
 * Counted "in a row": refusals since the last message the service took on that channel, so one that
 * goes through ends it. That is the message handed over last and not the one whose outcome came in
 * last: a late report, or what staff find out about an older message, says nothing about today.
 * Channels and counts only; no person, address, title or error text.
 */
@Injectable()
export class DeliveryGauges implements OnModuleInit {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(CHANNEL_PROVIDERS) private readonly providers: ChannelProviderPort[],
    private readonly gauges: ModuleGauges,
  ) {}

  onModuleInit(): void {
    this.gauges.register({
      name: 'sportspark_deliveries_refused_in_a_row',
      help: 'Messages the provider did not take from us since the last one it took',
      read: () => this.refused(),
    });
    this.gauges.register({
      name: 'sportspark_push_credentials_refused_in_a_row',
      help: 'Notices Apple or Google refused for our credentials since the last one they took',
      read: () => this.credentialsRefused(),
    });
  }

  private since(): Date {
    return new Date(this.clock.now().getTime() - LOOK_BACK_MS);
  }

  private async refused(): Promise<GaugeSample[]> {
    // `PROVIDER_ERROR` is also what staff record for a message that never arrived: not a refusal.
    const { rows } = await sql<{ channel: string; count: string }>`
      with taken as (
        select channel, max(attempted_at) as at from delivery_attempts
        where channel <> 'in_app' and accepted_at is not null and attempted_at > ${this.since()}
        group by channel
      )
      select a.channel, count(*) as count
      from delivery_attempts a left join taken t on t.channel = a.channel
      where a.status = 'failed' and a.failure_code = 'PROVIDER_ERROR'
        and a.failed_at > coalesce(t.at, ${this.since()})
        and coalesce(a.provider_response ->> 'reconciledBy', '') <> 'staff'
      group by a.channel
    `.execute(this.db);
    const counts = new Map(rows.map((r) => [r.channel, Number(r.count)]));
    return this.providers.map(({ channel }) => ({
      labels: { channel },
      value: counts.get(channel) ?? 0,
    }));
  }

  /** The push service took them; what Apple or Google said comes later, by platform. */
  private async credentialsRefused(): Promise<GaugeSample[]> {
    if (!this.providers.some((p) => p.channel === 'push')) return [];
    const { rows } = await sql<{ platform: string; count: string }>`
      with answers as (
        select d.platform, r.status, r.problem, r.settled_at
        from push_receipts r
        join push_devices d
          on d.organization_id = r.organization_id and d.id = r.push_device_id
        where r.settled_at > ${this.since()}
      ), taken as (
        select platform, max(settled_at) as at from answers where status = 'accepted'
        group by platform
      )
      select a.platform, count(*) as count
      from answers a left join taken t on t.platform = a.platform
      where a.status = 'rejected'
        and a.problem in (${sql.join(PUSH_CREDENTIAL_PROBLEMS)})
        and (t.at is null or a.settled_at > t.at)
      group by a.platform
    `.execute(this.db);
    const counts = new Map(rows.map((r) => [r.platform, Number(r.count)]));
    return ['ios', 'android'].map((platform) => ({
      labels: { platform },
      value: counts.get(platform) ?? 0,
    }));
  }
}
