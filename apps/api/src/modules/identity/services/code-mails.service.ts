import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CodeEmail,
  type EmailDeliveryValue,
  type Principal,
} from '@sportspark/contracts';
import { json, type CodeMailPurpose, type CodeMailStatus, type Db } from '@sportspark/db';
import { sql } from 'kysely';
import {
  APP_CONFIG,
  CLOCK,
  DATABASE,
  UnitOfWork,
  browserAppAddress,
  snapshotActor,
  type AppConfig,
  type Clock,
  type Trx,
} from '../../../kernel';
import { CodeMailMachine, type CodeMailEvent } from '../identity.machines';
import {
  bookingRosterInvitationText,
  invitationsPage,
  teamInvitationText,
  validFor,
} from './code-mail-drafts';
import {
  displayNamesOf,
  hashToken,
  maskContactValue,
  newToken,
  normalizeContactValue,
} from '../identity.shared';

/** The email that carries an invitation or claim code, as the issuing command writes it. */
export interface CodeMailDraft {
  organizationId: string;
  purpose: CodeMailPurpose;
  /** The invitation or claim the code opens. */
  referenceId: string;
  recipientEmail: string;
  subject: string;
  /** Plain text with `{{code}}` or `{{link}}` where the code goes. */
  body: string;
  /** Where `{{link}}` leads, with `{{code}}` in place of the code. */
  linkTemplate?: string;
  /** The emailed code stops working with the invitation. */
  expiresAt: Date;
}

/** One email handed to the sender: the only place the emailed code exists outside the mailbox. */
export interface CodeMailHandOff {
  id: string;
  /** New for every hand-off, as the text (its code) is: the provider's idempotency key. */
  handOffId: string;
  organizationId: string;
  /** Who the email is from, in the words people know. */
  senderName: string;
  recipientEmail: string;
  subject: string;
  body: string;
  correlationId: string | null;
  attempts: number;
}

/** What the provider said (§4.11), and nothing more. */
export type CodeMailOutcome =
  | { kind: 'sent'; provider: string; providerMessageId: string }
  /** `ours`: the provider refused our key or sending address, not this one message. */
  | { kind: 'failed'; provider: string; reason: string; ours?: boolean }
  | { kind: 'unknown'; provider: string; reason: string }
  | { kind: 'postponed'; provider: string; reason: string; retryAfterSeconds: number };

/** Whoever sends emails (the communications module) tells whether it can now. */
export interface CodeMailSender {
  available(): boolean;
  /** An email was queued; the poll loop is the durable path. */
  kick(): void;
}

/** A provider that keeps asking to come back later is given up on after this many hand-offs. */
const MAX_ATTEMPTS = 6;
/** "Send again" within this time would only make a second copy of the same email. */
const RESEND_AFTER_SECONDS = 60;
/** Emails per invitation or claim, "Send again" included: a bound on what one record can send. */
const MAX_MAILS = 5;
/** Emails one customer's invitations may send in a day; more invitations are shared by hand. */
const MAX_CUSTOMER_MAILS_PER_DAY = 60;
const DAY_MS = 86_400_000;
/** Stands where an address was, in the row of an email that is finished with (§4.14). */
const REMOVED_ADDRESS = '[removed]';

/**
 * How the recorded failure begins when the provider took nothing from us: a wrong key, an address
 * that may not send, or a service that stayed away. The health watch counts them (§5.11).
 */
export const NOT_TAKEN = 'The provider did not take it: ';

/** §4.14: a provider's error may repeat the email it was sent, and that holds a working code. */
const failureOf = (reason: string) =>
  reason.replace(/[A-Za-z0-9_-]{40,}/g, '[code left out]').slice(0, 500);

export const NO_CODE_EMAIL: CodeEmail = { emailDelivery: 'not_sent', emailedTo: null };

const EMAIL_STATE: Readonly<Record<CodeMailStatus, EmailDeliveryValue>> = {
  queued: 'queued',
  sending: 'queued',
  sent: 'sent',
  failed: 'failed',
  unknown: 'unknown',
  withdrawn: 'not_sent',
};

/**
 * Emailing invitation and claim codes (SPK-IAM-002, SPK-IAM-004, §4.11, §4.14, migration 0116).
 *
 * The code the issuer sees once is never stored, so it cannot be emailed later. The emailed code is
 * a second one for the same invitation: `take()` makes it, stores its hash, and hands it to the
 * sender in memory; accepting checks both hashes. No row, event, log or audit record holds a code.
 *
 * - The issuing command queues the email in its own transaction; without a sender that can send
 *   now, nothing is queued and the answer is `not_sent`, so the screen says to hand the code over.
 * - A hand-off that was cut off (the lease ran out while `sending`) becomes `unknown` and is never
 *   repeated on its own: the email may have arrived.
 * - "Send again" withdraws the earlier email, whose code stops working, and queues a new one.
 */
@Injectable()
export class CodeMailsService {
  private sender: CodeMailSender | null = null;

  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  connect(sender: CodeMailSender): void {
    this.sender = sender;
  }

  /** Where the browser app is while it is on, for the words of an email. */
  get browserApp(): string | null {
    return browserAppAddress(this.config);
  }

  /** Whether an email queued now would be sent. */
  available(): boolean {
    return this.sender?.available() ?? false;
  }

  /** Queues the email in the caller's transaction; `not_sent` when nothing can send it. */
  async queue(
    trx: Trx,
    principal: Principal,
    draft: CodeMailDraft,
    correlationId: string | null,
  ): Promise<CodeEmail> {
    if (!this.available()) return NO_CODE_EMAIL;
    const now = this.clock.now();
    if (await this.spentToday(trx, principal, now)) return NO_CODE_EMAIL;
    await this.withdraw(trx, draft.organizationId, draft.purpose, draft.referenceId);
    const recipientEmail = normalizeContactValue('email', draft.recipientEmail);
    await trx
      .insertInto('identity_code_mails')
      .values({
        id: newId(),
        organization_id: draft.organizationId,
        purpose: draft.purpose,
        reference_id: draft.referenceId,
        recipient_email: recipientEmail,
        subject: draft.subject.slice(0, 200),
        body: draft.body,
        link_template: draft.linkTemplate ?? null,
        token_hash: null,
        not_before: now,
        lease_until: null,
        expires_at: draft.expiresAt,
        provider: null,
        provider_message_id: null,
        failure: null,
        sent_at: null,
        requested_by: json(snapshotActor(principal)),
        correlation_id: correlationId,
        created_at: now,
        updated_at: now,
      })
      .execute();
    this.sender?.kick();
    return { emailDelivery: 'queued', emailedTo: maskContactValue('email', recipientEmail) };
  }

  /**
   * §4.14: tells the person that their request is finished. It holds no code. The address is taken
   * out of the row once the email has gone or was given up on (`move`): by then the person's
   * contact details are deleted, and this row must not be the one place that still has them.
   */
  async queuePrivacyAnswer(
    trx: Trx,
    principal: Principal,
    mail: {
      organizationId: string;
      requestId: string;
      recipientEmail: string;
      subject: string;
      body: string;
    },
    correlationId: string | null,
  ): Promise<CodeEmail> {
    return this.queue(
      trx,
      principal,
      {
        organizationId: mail.organizationId,
        purpose: 'privacy_request',
        referenceId: mail.requestId,
        recipientEmail: mail.recipientEmail,
        subject: mail.subject,
        body: mail.body,
        expiresAt: new Date(this.clock.now().getTime() + 7 * DAY_MS),
      },
      correlationId,
    );
  }

  /**
   * For the modules that own invitations of their own: a team invitation (competition) and a place
   * on a rental's roster (enrollment), in the caller's transaction. An invitation to a phone number
   * or to a known person is not emailed.
   */
  async queueInvitation(
    trx: Trx,
    principal: Principal,
    invitation: {
      organizationId: string;
      id: string;
      contact: { kind: 'email' | 'phone'; value: string } | null;
      expiresAt: Date;
    } & (
      { purpose: 'team_invitation'; teamName: string } | { purpose: 'booking_roster_invitation' }
    ),
    correlationId: string | null,
  ): Promise<CodeEmail> {
    if (invitation.contact?.kind !== 'email') return NO_CODE_EMAIL;
    const words = {
      ...(await this.namesFor(trx, invitation.organizationId, principal.personId)),
      validFor: validFor(this.clock.now(), invitation.expiresAt),
      browserApp: this.browserApp,
    };
    const recipientEmail = invitation.contact.value;
    const text =
      invitation.purpose === 'team_invitation'
        ? teamInvitationText({
            ...words,
            recipientEmail,
            subjectName: invitation.teamName,
            page: invitationsPage(this.config.PUBLIC_LINK_BASE_URL, this.browserApp),
          })
        : bookingRosterInvitationText({ ...words, invitationId: invitation.id });
    return this.queue(
      trx,
      principal,
      {
        organizationId: invitation.organizationId,
        purpose: invitation.purpose,
        referenceId: invitation.id,
        recipientEmail,
        ...text,
        expiresAt: invitation.expiresAt,
      },
      correlationId,
    );
  }

  /** Whether this customer's invitations already sent a day's worth of emails (never staff). */
  private async spentToday(trx: Trx, principal: Principal, now: Date): Promise<boolean> {
    if (principal.staffRoles.length > 0) return false;
    if (principal.organizationId === null || principal.personId === null) return true;
    const row = await trx
      .selectFrom('identity_code_mails')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('organization_id', '=', principal.organizationId)
      .where('created_at', '>', new Date(now.getTime() - DAY_MS))
      .where(sql<boolean>`requested_by ->> 'personId' = ${principal.personId}`)
      .executeTakeFirstOrThrow();
    return Number(row.n) >= MAX_CUSTOMER_MAILS_PER_DAY;
  }

  /** "Send again": refused right after the last email, and after `MAX_MAILS` of them. */
  async resend(
    trx: Trx,
    principal: Principal,
    draft: CodeMailDraft,
    correlationId: string | null,
  ): Promise<CodeEmail> {
    if (!this.available()) {
      throw errors.resourceConflict('Email is not set up here. Hand the code over yourself.', {
        code: 'EMAIL_NOT_AVAILABLE',
      });
    }
    const earlier = await trx
      .selectFrom('identity_code_mails')
      .select(['created_at'])
      .where('organization_id', '=', draft.organizationId)
      .where('purpose', '=', draft.purpose)
      .where('reference_id', '=', draft.referenceId)
      .orderBy('created_at', 'desc')
      .execute();
    if (earlier.length >= MAX_MAILS) {
      throw errors.resourceConflict(
        'This was emailed several times already. Hand the code over, or make a new one.',
        { code: 'EMAIL_LIMIT_REACHED' },
      );
    }
    const last = earlier[0];
    const waited = last ? this.clock.now().getTime() - new Date(last.created_at).getTime() : null;
    if (waited !== null && waited < RESEND_AFTER_SECONDS * 1000) {
      throw errors.resourceConflict('This was emailed a moment ago. Try again in a minute.', {
        code: 'EMAIL_JUST_SENT',
      });
    }
    return this.queue(trx, principal, draft, correlationId);
  }

  /** The emailed code stops working, and a waiting email is not sent. */
  async withdraw(
    trx: Trx,
    organizationId: string,
    purpose: CodeMailPurpose,
    referenceId: string,
  ): Promise<void> {
    const live = await trx
      .selectFrom('identity_code_mails')
      .select(['id', 'status'])
      .where('organization_id', '=', organizationId)
      .where('purpose', '=', purpose)
      .where('reference_id', '=', referenceId)
      .where('status', '<>', 'withdrawn')
      .forUpdate()
      .executeTakeFirst();
    if (!live) return;
    await trx
      .updateTable('identity_code_mails')
      .set({ status: CodeMailMachine.next(live.status, 'withdraw'), lease_until: null })
      .where('organization_id', '=', organizationId)
      .where('id', '=', live.id)
      .execute();
  }

  /** Whether `token` is the code emailed for this invitation (and not withdrawn since). */
  async matches(
    db: Db | Trx,
    organizationId: string,
    purpose: CodeMailPurpose,
    referenceId: string,
    token: string,
  ): Promise<boolean> {
    return (await this.referenceOf(db, organizationId, purpose, token)) === referenceId;
  }

  /** The invitation or claim an emailed code opens; null for a code that was never emailed. */
  async referenceOf(
    db: Db | Trx,
    organizationId: string,
    purpose: CodeMailPurpose,
    token: string,
  ): Promise<string | null> {
    const row = await db
      .selectFrom('identity_code_mails')
      .select('reference_id')
      .where('organization_id', '=', organizationId)
      .where('purpose', '=', purpose)
      .where('token_hash', '=', hashToken(token))
      .where('status', '<>', 'withdrawn')
      .executeTakeFirst();
    return row?.reference_id ?? null;
  }

  /** What became of the email of each invitation or claim; an id without one is absent. */
  async deliveries(
    db: Db | Trx,
    organizationId: string,
    purpose: CodeMailPurpose,
    referenceIds: readonly string[],
  ): Promise<Map<string, CodeEmail>> {
    if (referenceIds.length === 0) return new Map();
    const rows = await db
      .selectFrom('identity_code_mails')
      .select(['reference_id', 'status', 'recipient_email'])
      .where('organization_id', '=', organizationId)
      .where('purpose', '=', purpose)
      .where('reference_id', 'in', [...referenceIds])
      .where('status', '<>', 'withdrawn')
      .execute();
    return new Map(
      rows.map((r) => [
        r.reference_id,
        {
          emailDelivery: EMAIL_STATE[r.status],
          emailedTo: maskContactValue('email', r.recipient_email),
        },
      ]),
    );
  }

  /** The organization's and the requester's names, for the words of an email. */
  async namesFor(
    db: Db | Trx,
    organizationId: string,
    requesterPersonId: string | null,
  ): Promise<{ organizationName: string; invitedByName: string | null }> {
    const organization = await db
      .selectFrom('organizations')
      .select('name')
      .where('id', '=', organizationId)
      .executeTakeFirst();
    const names = await displayNamesOf(
      db,
      organizationId,
      requesterPersonId ? [requesterPersonId] : [],
    );
    return {
      organizationName: organization?.name ?? '',
      invitedByName: requesterPersonId ? (names.get(requesterPersonId) ?? null) : null,
    };
  }

  // -------------------------------------------------------------------------------------------
  // For the sender
  // -------------------------------------------------------------------------------------------

  /**
   * Takes the emails that are due, each with a new code whose hash is stored before this commits.
   * Hand-offs cut off earlier are recorded as `unknown` first; an email whose invitation has ended
   * is not sent. `pausedOrganizations` (recovering from a restore, §5.8) keep theirs waiting.
   */
  async take(
    limit: number,
    leaseSeconds: number,
    pausedOrganizations: readonly string[],
  ): Promise<CodeMailHandOff[]> {
    const now = this.clock.now();
    const notPaused =
      pausedOrganizations.length === 0
        ? sql<boolean>`true`
        : sql<boolean>`organization_id not in (${sql.join(
            pausedOrganizations.map((id) => sql`${id}::uuid`),
          )})`;
    return this.uow.run(async ({ trx }) => {
      const lost = await trx
        .selectFrom('identity_code_mails')
        .select(['id', 'status'])
        .where('status', '=', 'sending')
        .where('lease_until', '<', now)
        .forUpdate()
        .skipLocked()
        .execute();
      for (const row of lost) {
        await this.move(trx, row, 'lose', {
          failure: 'The hand-over was cut off before the provider answered.',
          lease_until: null,
        });
      }
      const due = await trx
        .selectFrom('identity_code_mails')
        .selectAll()
        .where('status', '=', 'queued')
        .where('not_before', '<=', now)
        .where(notPaused)
        .orderBy('not_before')
        .orderBy('id')
        .limit(limit)
        .forUpdate()
        .skipLocked()
        .execute();
      const handOffs: CodeMailHandOff[] = [];
      for (const row of due) {
        if (new Date(row.expires_at).getTime() <= now.getTime()) {
          await this.move(trx, row, 'reject', { failure: 'The invitation ended first.' });
          continue;
        }
        const token = newToken();
        await this.move(trx, row, 'hand_over', {
          token_hash: hashToken(token),
          attempts: row.attempts + 1,
          lease_until: new Date(now.getTime() + leaseSeconds * 1000),
        });
        const link = row.link_template?.replaceAll('{{code}}', token) ?? '';
        const { organizationName } = await this.namesFor(trx, row.organization_id, null);
        handOffs.push({
          id: row.id,
          handOffId: newId(),
          organizationId: row.organization_id,
          senderName: organizationName,
          recipientEmail: row.recipient_email,
          subject: row.subject,
          body: row.body.replaceAll('{{link}}', link).replaceAll('{{code}}', token),
          correlationId: row.correlation_id,
          attempts: row.attempts + 1,
        });
      }
      return handOffs;
    });
  }

  /** Records what the provider said; an email withdrawn or settled meanwhile is left alone. */
  async settle(id: string, outcome: CodeMailOutcome): Promise<void> {
    await this.uow.run(async ({ trx }) => {
      const row = await trx
        .selectFrom('identity_code_mails')
        .select(['id', 'status', 'attempts'])
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!row || row.status !== 'sending') return;
      const now = this.clock.now();
      const common = { provider: outcome.provider, lease_until: null };
      if (outcome.kind === 'sent') {
        await this.move(trx, row, 'accept', {
          ...common,
          provider_message_id: outcome.providerMessageId,
          sent_at: now,
          failure: null,
        });
      } else if (outcome.kind === 'postponed' && row.attempts < MAX_ATTEMPTS) {
        // Nothing was taken, so the code made for this hand-off is thrown away with it.
        await this.move(trx, row, 'postpone', {
          ...common,
          token_hash: null,
          failure: failureOf(outcome.reason),
          not_before: new Date(now.getTime() + Math.max(1, outcome.retryAfterSeconds) * 1000),
        });
      } else {
        const notTaken =
          outcome.kind === 'postponed' || (outcome.kind === 'failed' && outcome.ours === true);
        await this.move(trx, row, outcome.kind === 'unknown' ? 'lose' : 'reject', {
          ...common,
          failure: failureOf(`${notTaken ? NOT_TAKEN : ''}${outcome.reason}`),
        });
      }
    });
  }

  private async move(
    trx: Trx,
    row: { id: string; status: CodeMailStatus },
    event: CodeMailEvent,
    set: {
      token_hash?: string | null;
      attempts?: number;
      lease_until?: Date | null;
      not_before?: Date;
      provider?: string;
      provider_message_id?: string;
      sent_at?: Date;
      failure?: string | null;
    },
  ): Promise<void> {
    const status = CodeMailMachine.next(row.status, event);
    await trx
      .updateTable('identity_code_mails')
      .set({ ...set, status })
      .where('id', '=', row.id)
      .where('status', '=', row.status)
      .execute();
    if (status !== 'queued' && status !== 'sending') {
      await trx
        .updateTable('identity_code_mails')
        .set({ recipient_email: REMOVED_ADDRESS })
        .where('id', '=', row.id)
        .where('purpose', '=', 'privacy_request')
        .execute();
    }
  }
}
