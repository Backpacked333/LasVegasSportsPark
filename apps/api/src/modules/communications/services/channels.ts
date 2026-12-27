import { Inject, Injectable } from '@nestjs/common';
import type { DeliveryChannelValue, NotificationCategoryValue } from '@sportspark/contracts';
import { CHANNEL_PROVIDERS, type ChannelProviderPort, type ExternalChannel } from '../ports';
import { MessageLinks } from './message-links';

/**
 * Which channels this deployment sends on today (§5.2, DEC-020). One answer for the composer's
 * count, the dispatch and the preference screens, so nobody is offered or promised a channel that
 * cannot carry the message.
 */
@Injectable()
export class Channels {
  constructor(
    @Inject(CHANNEL_PROVIDERS) private readonly providers: ChannelProviderPort[],
    private readonly links: MessageLinks,
  ) {}

  /**
   * The adapter that may carry this category on the channel. None: no provider is selected for it,
   * or it is promotional email without a way to stop it and the postal address (SPK-COMMS-007).
   */
  providerFor(
    channel: ExternalChannel,
    category: NotificationCategoryValue,
  ): ChannelProviderPort | null {
    if (channel === 'email' && !this.links.emailAllowed(category)) return null;
    return this.providers.find((p) => p.channel === channel) ?? null;
  }

  available(channel: DeliveryChannelValue, category: NotificationCategoryValue): boolean {
    return channel === 'in_app' || this.providerFor(channel, category) !== null;
  }
}
