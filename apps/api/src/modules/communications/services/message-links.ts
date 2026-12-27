import { createHmac, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { NotificationCategoryValue } from '@sportspark/contracts';
import { APP_CONFIG, browserAppAddress, MODULE_SETTINGS, type AppConfig } from '../../../kernel';
import type { NotificationRow } from '../communications.shared';
import { StaffSite } from '../../identity';
import type { CommunicationsSettingsValue } from './activity-reminders';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The customer app's scheme and its one landing route for links (apps/mobile link-targets.ts). */
const APP_LINK = 'sportspark://link';

/**
 * Where a message link may lead in the customer app: a closed list, and ids only as UUIDs. The app
 * checks the same list again, and a link never does anything by itself (§4.13).
 */
export type MessageLinkTarget =
  | { to: 'inbox' }
  | { to: 'invitations' }
  | { to: 'family' }
  | { to: 'preferences' }
  | { to: 'waitlist'; id: string }
  | { to: 'activity'; id: string };

/**
 * Every address written into a message (§4.13, SPK-COMMS-001). A mail app opens only `https`
 * links. While the browser app is on, a link into the app is its own `/link` page: a phone with the
 * app opens the app, everybody else the same place in the browser (ADR-012). While it is off, the
 * `/v1/open` page at `PUBLIC_LINK_BASE_URL` hands over to the app. `/v1/unsubscribe`, there too,
 * switches promotional email off.
 *
 * An unsubscribe link names the delivery attempt it came with, signed with `PUBLIC_LINK_SECRET`: it
 * cannot be guessed or changed to another person's, it holds no address or name, and it keeps
 * working for as long as the message exists (people unsubscribe from old email).
 */
@Injectable()
export class MessageLinks {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(MODULE_SETTINGS('communications'))
    private readonly settings: CommunicationsSettingsValue,
    private readonly staffSite: StaffSite,
  ) {}

  /** The https address that opens the target; null without a public address. */
  open(target: MessageLinkTarget): string | null {
    const inBrowser = this.inBrowser(target);
    if (inBrowser !== null) return inBrowser;
    const base = this.base();
    return base === null ? null : `${base}/v1/open?${queryOf(target)}`;
  }

  /**
   * SPK-STAFF-002: where somebody answers an offer of work and reads what changed about it, on the
   * staff site, or where staff offer a declined place to the next person; null for every other
   * notice and when the deployment does not name that site.
   */
  staff(notification: Pick<NotificationRow, 'subject_type' | 'subject_id'>): string | null {
    switch (notification.subject_type) {
      case 'assignment':
        return this.staffSite.page('/workspace');
      case 'declined_assignment':
        return this.staffSite.page(`/staff/assignments/${notification.subject_id}`);
      default:
        return null;
    }
  }

  /** The same target as an address of the app itself (push notices, and the page's own button). */
  static inApp(target: MessageLinkTarget): string {
    return `${APP_LINK}?${queryOf(target)}`;
  }

  /** The same target in the browser app; null while it is off. */
  inBrowser(target: MessageLinkTarget): string | null {
    const app = browserAppAddress(this.config);
    return app === null ? null : `${app}/link/?${queryOf(target)}`;
  }

  /** Switches promotional email off for the person this attempt was for, without signing in. */
  unsubscribe(attemptId: string): string | null {
    const base = this.base();
    const signature = this.signature(attemptId);
    if (base === null || signature === null) return null;
    return `${base}/v1/unsubscribe?t=${attemptId}.${signature}`;
  }

  /** The attempt an unsubscribe token names; null for a token this service did not write. */
  readUnsubscribe(token: unknown): string | null {
    if (typeof token !== 'string' || token.length > 200) return null;
    const [attemptId, given, ...rest] = token.split('.');
    if (!attemptId || !given || rest.length > 0 || !UUID.test(attemptId)) return null;
    const expected = this.signature(attemptId.toLowerCase());
    if (expected === null) return null;
    const a = Buffer.from(given, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b) ? attemptId.toLowerCase() : null;
  }

  /** The sender's postal address, which promotional email must carry. */
  get postalAddress(): string | null {
    return this.settings.POSTAL_ADDRESS ?? null;
  }

  /**
   * Whether an email of this category may be sent at all (SPK-COMMS-007). Promotional email needs a
   * way to stop it and the sender's postal address; until the deployment has both, none is sent
   * and staff see the channel as unavailable. Essential email needs neither.
   */
  emailAllowed(category: NotificationCategoryValue): boolean {
    return (
      category !== 'promotional' ||
      (this.postalAddress !== null &&
        this.base() !== null &&
        this.config.PUBLIC_LINK_SECRET !== undefined)
    );
  }

  private base(): string | null {
    return this.config.PUBLIC_LINK_BASE_URL?.replace(/\/+$/, '') ?? null;
  }

  private signature(attemptId: string): string | null {
    const secret = this.config.PUBLIC_LINK_SECRET;
    return secret === undefined
      ? null
      : createHmac('sha256', secret).update(`unsubscribe:${attemptId}`).digest('base64url');
  }
}

/**
 * Where a notice's link leads: to the place itself where the app has one for it, else to the
 * inbox, which holds the whole notice. Null for a notice that is read on the staff site (somebody's
 * own work, a notice to a staff role): the customer app has nothing to show for it.
 */
export function linkTargetOf(
  notification: Pick<NotificationRow, 'kind' | 'subject_type' | 'subject_id' | 'details_after'>,
  basis: string,
): MessageLinkTarget | null {
  if (
    basis === 'staff_role' ||
    notification.kind === 'assignment_offer' ||
    notification.subject_type === 'assignment'
  ) {
    return null;
  }
  if (notification.kind === 'team_invitation') return { to: 'invitations' };
  const entryId = waitlistEntryOf(notification);
  return entryId === null ? { to: 'inbox' } : { to: 'waitlist', id: entryId };
}

/**
 * The place on a waitlist a notice is about, or null: its subject, or for an offer (whose subject
 * is the offer) the entry enrollment names in the details.
 */
function waitlistEntryOf(
  notification: Pick<NotificationRow, 'subject_type' | 'subject_id' | 'details_after'>,
): string | null {
  const details = notification.details_after as { waitlistEntryId?: unknown } | null;
  const id =
    notification.subject_type === 'waitlist_entry'
      ? notification.subject_id
      : notification.subject_type === 'waitlist_offer'
        ? details?.waitlistEntryId
        : null;
  return typeof id === 'string' && UUID.test(id) ? id : null;
}

/** Reads a target from the query of the `/v1/open` page; null for anything not on the list. */
export function readLinkTarget(query: Record<string, unknown>): MessageLinkTarget | null {
  const { to, id } = query;
  switch (to) {
    case 'inbox':
    case 'invitations':
    case 'family':
    case 'preferences':
      return { to };
    case 'waitlist':
    case 'activity':
      return typeof id === 'string' && UUID.test(id) ? { to, id: id.toLowerCase() } : null;
    default:
      return null;
  }
}

function queryOf(target: MessageLinkTarget): string {
  return new URLSearchParams(target).toString();
}
