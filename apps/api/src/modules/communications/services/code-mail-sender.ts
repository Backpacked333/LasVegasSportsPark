import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  APP_CONFIG,
  BackgroundWorkers,
  RecoveryMode,
  type AppConfig,
  type BackgroundWorker,
} from '../../../kernel';
import {
  CodeMailsService,
  type CodeMailHandOff,
  type CodeMailOutcome,
  type CodeMailSender,
} from '../../identity';
import { CHANNEL_PROVIDERS, type ChannelProviderPort } from '../ports';

/** One email at a time, so a hand-off never outlives its lease. */
const LEASE_SECONDS = 120;

/**
 * Sends the emails that carry invitation and claim codes (SPK-IAM-002, SPK-IAM-004, §4.11, §4.14).
 *
 * They are not notifications: the address may belong to nobody known here, and the text holds a
 * code that no row, event or log may keep. Identity owns the queue and makes the code
 * (`CodeMailsService.take`); this worker hands the finished text to the selected email provider,
 * outside any transaction, and reports exactly what the provider said. It logs no address or text.
 *
 * Without an email provider nothing is queued, and the screens say to hand the code over. Nothing
 * is sent for an organization recovering from a restore (§5.8).
 */
@Injectable()
export class CodeMailSenderWorker implements OnModuleInit, CodeMailSender, BackgroundWorker {
  readonly name = 'communications.code_mails';
  private readonly logger = new Logger(CodeMailSenderWorker.name);
  private timer: NodeJS.Timeout | null = null;
  private started = false;
  private inFlight: Promise<void> | null = null;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CHANNEL_PROVIDERS) private readonly providers: ChannelProviderPort[],
    private readonly workers: BackgroundWorkers,
    private readonly recovery: RecoveryMode,
    private readonly mails: CodeMailsService,
  ) {}

  onModuleInit(): void {
    this.mails.connect(this);
    this.workers.register(this);
  }

  available(): boolean {
    return this.provider() !== null;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.timer = setInterval(() => void this.tick(), this.config.OUTBOX_POLL_INTERVAL_MS);
    void this.tick();
  }

  /** Stops taking emails and resolves once the one in hand is recorded (§4.12, R3-OPERATIONS-10). */
  stop(): Promise<void> {
    this.started = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    return this.inFlight ?? Promise.resolve();
  }

  kick(): void {
    if (!this.started) return;
    setTimeout(() => void this.tick(), 25);
  }

  /** Sends everything that is due; the number handed to the provider. */
  runOnce(): Promise<number> {
    return this.sendWhile(() => true);
  }

  private async sendWhile(running: () => boolean): Promise<number> {
    const provider = this.provider();
    if (!provider) return 0;
    let sent = 0;
    while (running()) {
      const [mail] = await this.mails.take(
        1,
        LEASE_SECONDS,
        await this.recovery.activeOrganizations(),
      );
      if (!mail) return sent;
      await this.mails.settle(mail.id, await this.send(provider, mail));
      sent += 1;
    }
    return sent;
  }

  private provider(): ChannelProviderPort | null {
    return this.providers.find((p) => p.channel === 'email') ?? null;
  }

  private tick(): Promise<void> {
    if (this.inFlight || !this.started) return this.inFlight ?? Promise.resolve();
    this.inFlight = this.sendWhile(() => this.started)
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.error(`sending invitation emails failed: ${String(error)}`);
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async send(
    provider: ChannelProviderPort,
    mail: CodeMailHandOff,
  ): Promise<CodeMailOutcome> {
    try {
      const result = await provider.send({
        attemptId: mail.handOffId,
        organizationId: mail.organizationId,
        notificationId: mail.id,
        channel: 'email',
        // The address need not belong to anyone known here.
        personId: '',
        address: mail.recipientEmail,
        addresses: [mail.recipientEmail],
        title: mail.subject,
        body: mail.body,
        category: 'operational',
        correlationId: mail.correlationId,
      });
      return result.outcome === 'accepted'
        ? { kind: 'sent', provider: provider.name, providerMessageId: result.providerMessageId }
        : { kind: result.outcome, provider: provider.name, reason: result.error };
    } catch (error) {
      return {
        kind: 'unknown',
        provider: provider.name,
        reason: `provider adapter failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
