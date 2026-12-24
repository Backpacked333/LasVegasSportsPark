import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  GUARDIAN_STATEMENT,
  newId,
  type AcceptAgreementsInput,
  type AccountAgreement,
  type MyAgreements,
  type Principal,
} from '@sportspark/contracts';
import type { AccountAgreementsTable, Db } from '@sportspark/db';
import type { Selectable } from 'kysely';
import {
  AuditWriter,
  CLOCK,
  DATABASE,
  MODULE_SETTINGS,
  UnitOfWork,
  type Clock,
  type Trx,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { IdentitySettings, type IdentitySettingsValue } from '../identity.settings';
import { iso } from '../identity.shared';
import { guardiansOf } from './guardians';

const toAgreement = (row: Selectable<AccountAgreementsTable>): AccountAgreement => ({
  id: row.id,
  document: row.document,
  version: row.version,
  childPersonId: row.child_person_id,
  acceptedAt: iso(row.accepted_at),
});

/**
 * What an account agreed to (SPK-IAM-001, §4.7, §4.14, migration 0131): the owner's privacy notice
 * and terms in the version in force, and the parent's statement about a child they added. Rows are
 * only ever added: the record says who accepted which version, when, and in which app.
 *
 * Until the owner's documents are set up (`IDENTITY_PRIVACY_NOTICE_URL`, `IDENTITY_TERMS_URL`,
 * `IDENTITY_AGREEMENTS_VERSION`) nothing is asked and nothing can be accepted: an acceptance of a
 * document that does not exist would mean nothing.
 */
@Injectable()
export class AgreementsService {
  constructor(
    @Inject(DATABASE) private readonly db: Db,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(MODULE_SETTINGS(IdentitySettings.module))
    private readonly settings: IdentitySettingsValue,
    private readonly uow: UnitOfWork,
    private readonly audit: AuditWriter,
  ) {}

  /** The documents in force: published, and with a version to accept. */
  private published(): { document: 'privacy' | 'terms'; url: string }[] {
    const { PRIVACY_NOTICE_URL, TERMS_URL } = this.settings;
    return [
      ...(PRIVACY_NOTICE_URL ? [{ document: 'privacy' as const, url: PRIVACY_NOTICE_URL }] : []),
      ...(TERMS_URL ? [{ document: 'terms' as const, url: TERMS_URL }] : []),
    ];
  }

  /** GET /v1/me/agreements. */
  async mine(principal: Principal): Promise<MyAgreements> {
    const { organizationId, accountId } = this.accountOf(principal);
    return this.read(this.db, organizationId, accountId);
  }

  /** POST /v1/me/agreements: a repeat of an acceptance changes nothing. */
  async accept(
    principal: Principal,
    input: AcceptAgreementsInput,
    correlationId: string | null,
  ): Promise<MyAgreements> {
    const { organizationId, accountId } = this.accountOf(principal);
    const now = this.clock.now();
    return this.uow.run(async ({ trx }) => {
      for (const line of input.accept) {
        if (line.document === 'guardian_statement') {
          await this.requireGuardian(trx, principal, organizationId, line, now);
        } else {
          if (line.childPersonId) {
            throw errors.validation('The privacy notice and the terms are not about one child.');
          }
          this.requireInForce(line.document, line.version);
        }
        const id = newId();
        const added = await trx
          .insertInto('account_agreements')
          .values({
            id,
            organization_id: organizationId,
            account_id: accountId,
            person_id: principal.personId,
            document: line.document,
            version: line.version,
            child_person_id: line.childPersonId ?? null,
            client: input.client,
            accepted_at: now,
          })
          .onConflict((oc) => oc.doNothing())
          .executeTakeFirst();
        if (Number(added.numInsertedOrUpdatedRows ?? 0) === 0) continue;
        await this.audit.record(trx, {
          organizationId,
          actor: principal,
          action: IdentityActions.acceptAgreements.id,
          targetType: 'account_agreement',
          targetId: id,
          afterRevision: 1,
          correlationId,
          details: {
            document: line.document,
            version: line.version,
            childPersonId: line.childPersonId ?? null,
            client: input.client,
          },
        });
      }
      return this.read(trx, organizationId, accountId);
    });
  }

  private async read(db: Db | Trx, organizationId: string, accountId: string) {
    const rows = await db
      .selectFrom('account_agreements')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('account_id', '=', accountId)
      .orderBy('accepted_at', 'desc')
      .orderBy('id', 'desc')
      .limit(200)
      .execute();
    const version = this.settings.AGREEMENTS_VERSION ?? null;
    const documents = this.published().map((d) => ({
      ...d,
      accepted: rows.some((r) => r.document === d.document && r.version === version),
    }));
    return {
      version,
      documents,
      toAccept: version === null ? [] : documents.filter((d) => !d.accepted).map((d) => d.document),
      accepted: rows.map(toAgreement),
    };
  }

  /** An account accepts for itself, with or without a person record yet; never staff for others. */
  private accountOf(principal: Principal): { organizationId: string; accountId: string } {
    const { organizationId, accountId } = principal;
    if (!organizationId || !accountId || principal.kind === 'system') {
      throw errors.authenticationRequired();
    }
    return { organizationId, accountId };
  }

  private requireInForce(document: 'privacy' | 'terms', version: string): void {
    const published = this.published().some((d) => d.document === document);
    if (!published || !this.settings.AGREEMENTS_VERSION) {
      throw errors.resourceConflict('There is nothing to accept yet.', {
        code: 'AGREEMENT_NOT_PUBLISHED',
        document,
      });
    }
    if (version !== this.settings.AGREEMENTS_VERSION) {
      throw errors.resourceConflict('There is a newer version. Read it, then accept it.', {
        code: 'AGREEMENT_VERSION_CHANGED',
        document,
      });
    }
  }

  private async requireGuardian(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    line: { version: string; childPersonId?: string },
    now: Date,
  ): Promise<void> {
    if (!line.childPersonId) throw errors.validation('Say which child the statement is about.');
    if (line.version !== GUARDIAN_STATEMENT.version) {
      throw errors.resourceConflict('The statement was changed. Read it, then tick it again.', {
        code: 'AGREEMENT_VERSION_CHANGED',
        document: 'guardian_statement',
      });
    }
    const guardians = await guardiansOf(trx, organizationId, [line.childPersonId], now);
    if (!principal.personId || !guardians.get(line.childPersonId)?.includes(principal.personId)) {
      throw errors.protectedNotFound('person');
    }
  }
}
