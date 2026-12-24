import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type CodeEmail,
  type ErasePersonInput,
  type PersonErased,
  type Principal,
} from '@sportspark/contracts';
import { json, pgErrorCode } from '@sportspark/db';
import { sql } from 'kysely';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  MODULE_SETTINGS,
  Outbox,
  PersonalDataRegistry,
  UnitOfWork,
  assertExpectedRevision,
  erasureTerms,
  snapshotActor,
  type Clock,
  type ErasureTerms,
  type PrivacyScope,
  type Trx,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import { IdentityEvents } from '../identity.events';
import { IdentitySettings, type IdentitySettingsValue } from '../identity.settings';
import { privacyRequestFinishedText } from './code-mail-drafts';
import { CodeMailsService, NO_CODE_EMAIL } from './code-mails.service';
import { PrivacyRequestsService, type PrivacyRequestRow } from './privacy-requests.service';

/** What an erased person is called wherever a kept record still points at them. */
export const ERASED_NAME = { given: 'Removed', family: 'person' } as const;
/** The word that stands where a text was (migration 0133 accepts only values that hold it). */
const REMOVED = '[removed]';
const REASON = 'The record was deleted on request.';
/** A row or table stayed locked, or one search ran, longer than `limitWaiting` allows. */
const BUSY: ReadonlySet<string> = new Set(['55P03', '57014']);

/**
 * Carries out a reviewed deletion (§4.14, §4.7, migration 0133): `POST /v1/privacy-requests/{id}/erase`,
 * a system administrator only, in one transaction.
 *
 * Removed: names, birth dates, colours, email addresses and phone numbers, a child's emergency
 * contacts, sign-ins, care notes, households, access, notices, messages, devices, calendar links, notes and answers in every
 * module, and the people's names and contacts wherever else they were typed, the audit record's
 * own words included. Kept: payments, signed waivers and incident reports, results and attendance,
 * each pointing at a person record that is called "Removed person". Every module names its own
 * data (`personalData`) and what has to be settled first; this service writes only identity's
 * tables.
 *
 * It refuses while anything is open (`blockers`): money owed, an open access review, a running
 * registration, a staff role, a child another guardian also looks after.
 */
@Injectable()
export class PrivacyErasureService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(MODULE_SETTINGS(IdentitySettings.module))
    private readonly settings: IdentitySettingsValue,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly outbox: Outbox,
    private readonly requests: PrivacyRequestsService,
    private readonly personalData: PersonalDataRegistry,
    private readonly codeMails: CodeMailsService,
  ) {}

  async erase(
    principal: Principal,
    requestId: string,
    input: ErasePersonInput,
    correlationId: string | null,
  ): Promise<PersonErased> {
    const organizationId = principal.organizationId;
    if (!organizationId) throw errors.authenticationRequired();
    await this.authorization.require(principal, IdentityActions.erasePerson, {
      type: 'privacy_request',
      id: requestId,
      organizationId,
      protected: true,
    });
    const carriedOut = this.uow.run(async ({ trx }) => {
      await this.personalData.limitWaiting(trx);
      const request = await this.requests.lockOrRefuse(trx, organizationId, requestId);
      assertExpectedRevision(input.expectedRevision, request.revision);
      if (request.kind !== 'delete') {
        throw errors.resourceConflict('This request asks for a copy, not for a deletion.', {
          code: 'NOT_A_DELETION',
        });
      }
      if (request.status !== 'in_progress') {
        throw errors.invalidTransition('PrivacyRequest', request.status, 'complete');
      }
      const scope = await this.requests.scopeOf(trx, principal, request);
      await this.lockPeople(trx, scope);
      const blockers = await this.requests.blockers(trx, request, scope);
      if (blockers.length > 0) {
        throw errors.resourceConflict('Something has to be settled first.', {
          code: 'ERASURE_BLOCKED',
          blockers,
        });
      }

      const erasureId = newId();
      await trx
        .insertInto('privacy_erasures')
        .values({
          id: erasureId,
          organization_id: organizationId,
          request_id: request.id,
          person_ids: [...scope.personIds],
          account_ids: [...scope.accountIds],
          actor: json(snapshotActor(principal)),
          started_at: scope.at,
          finished_at: null,
        })
        .execute();

      const keep = await this.keptUntil(trx, scope);
      const email = request.requested_by_person_id
        ? await this.requests.emailOf(trx, organizationId, request.requested_by_person_id)
        : null;
      const terms = await this.termsOf(trx, scope);
      const signIns = await this.signInsOf(trx, scope);

      // Recorded before the text goes, so a name typed into the reason goes with the rest.
      const closed = await this.requests.move(trx, principal, request, 'complete', {
        action: IdentityActions.erasePerson.id,
        reason: input.reason,
        correlationId,
        keep,
        details: { personIds: scope.personIds, accountIds: scope.accountIds },
      });
      for (const personId of scope.personIds) {
        await this.outbox.enqueue(trx, IdentityEvents.personErased, {
          organizationId,
          aggregateType: 'person',
          aggregateId: personId,
          payload: { personId, requestId: request.id },
          correlationId,
        });
      }
      await this.endAccess(trx, scope, correlationId);
      await this.retireCareNotes(trx, scope);
      const removed = await this.personalData.erase(trx, scope, terms);
      await this.removeIdentity(trx, scope, removed);
      await trx
        .updateTable('privacy_erasures')
        .set({ finished_at: this.clock.now(), counts: json(removed) })
        .where('id', '=', erasureId)
        .execute();
      const confirmation = await this.tell(trx, principal, closed, email, keep, correlationId);
      return {
        request: await this.requests.detail(
          trx,
          principal,
          await this.requests.lockOrRefuse(trx, organizationId, requestId),
        ),
        removed,
        signIns,
        confirmation: confirmation.emailDelivery,
      };
    });
    return carriedOut.catch((error: unknown) => {
      if (!BUSY.has(pgErrorCode(error) ?? '')) throw error;
      throw errors.resourceConflict(
        'Somebody is working with these records right now. Nothing was deleted. Try again in a few minutes.',
        { code: 'ERASURE_BUSY' },
      );
    });
  }

  /** §4.9: a merge, a new registration of the person or a sign-in waits for this to finish. */
  private async lockPeople(trx: Trx, scope: PrivacyScope): Promise<void> {
    if (scope.personIds.length > 0) {
      await trx
        .selectFrom('persons')
        .select('id')
        .where('organization_id', '=', scope.organizationId)
        .where('id', 'in', [...scope.personIds])
        .orderBy('id')
        .forUpdate()
        .execute();
    }
    if (scope.accountIds.length > 0) {
      await trx
        .selectFrom('accounts')
        .select('id')
        .where('organization_id', '=', scope.organizationId)
        .where('id', 'in', [...scope.accountIds])
        .orderBy('id')
        .forUpdate()
        .execute();
    }
  }

  private async termsOf(trx: Trx, scope: PrivacyScope): Promise<ErasureTerms> {
    const ids = [...scope.personIds];
    if (ids.length === 0) return erasureTerms([], []);
    const people = await trx
      .selectFrom('persons')
      .select([
        'id',
        'kind',
        'given_name',
        'family_name',
        sql<string | null>`date_of_birth::text`.as('date_of_birth'),
      ])
      .where('organization_id', '=', scope.organizationId)
      .where('id', 'in', ids)
      .execute();
    const contacts = await trx
      .selectFrom('contact_points')
      .select(['kind', 'value'])
      .where('organization_id', '=', scope.organizationId)
      .where('person_id', 'in', ids)
      .execute();
    // An address a code was sent to before the person had a record of their own. A code for a
    // child's record went to an adult, whose address is not the child's to remove.
    const adults = people.filter((p) => p.kind === 'adult').map((p) => p.id);
    const invited =
      adults.length === 0
        ? []
        : await trx
            .selectFrom('claims')
            .select(['recipient_contact_kind as kind', 'recipient_contact_value as value'])
            .where('organization_id', '=', scope.organizationId)
            .where((eb) =>
              eb.or([
                eb('subject_person_id', 'in', adults),
                eb('accepted_by_person_id', 'in', adults),
              ]),
            )
            .unionAll(
              trx
                .selectFrom('invitations')
                .select(['recipient_contact_kind as kind', 'recipient_contact_value as value'])
                .where('organization_id', '=', scope.organizationId)
                .where((eb) =>
                  eb.or([
                    eb('recipient_person_id', 'in', adults),
                    eb('accepted_by_person_id', 'in', adults),
                  ]),
                ),
            )
            .execute();
    for (const contact of invited) {
      if (contact.kind && contact.value) {
        contacts.push({ kind: contact.kind, value: contact.value });
      }
    }
    // An address the desk also typed on a child's record is still the parent's: somebody who stays
    // keeps it wherever a text is not about the people being erased.
    const values = contacts.map((c) => c.value);
    const stay =
      values.length === 0
        ? []
        : await trx
            .selectFrom('contact_points')
            .select(['kind', 'value'])
            .where('organization_id', '=', scope.organizationId)
            .where('person_id', 'not in', ids)
            .where('value', 'in', values)
            .execute();
    const theirs = new Set(stay.map((c) => `${c.kind}:${c.value}`));
    return erasureTerms(
      people.map((p) => ({
        givenName: p.given_name,
        familyName: p.family_name,
        dateOfBirth: p.date_of_birth,
      })),
      contacts.map((c) => ({ ...c, shared: theirs.has(`${c.kind}:${c.value}`) })),
    );
  }

  /** The logins this system knew them by; the sign-in service itself is asked by hand (runbook). */
  private async signInsOf(trx: Trx, scope: PrivacyScope) {
    if (scope.accountIds.length === 0) return [];
    return trx
      .selectFrom('accounts')
      .select(['issuer', 'subject'])
      .where('organization_id', '=', scope.organizationId)
      .where('id', 'in', [...scope.accountIds])
      .orderBy('id')
      .execute();
  }

  /** Until when the kept records stay: from the settings, and a child's from their birth date. */
  private async keptUntil(
    trx: Trx,
    scope: PrivacyScope,
  ): Promise<{ payments_kept_until: string; forms_kept_until: string }> {
    const payments = yearsAfter(scope.at, this.settings.PAYMENT_RECORDS_KEPT_YEARS);
    const children =
      scope.personIds.length === 0
        ? []
        : await trx
            .selectFrom('persons')
            .select(sql<string>`date_of_birth::text`.as('born'))
            .where('organization_id', '=', scope.organizationId)
            .where('id', 'in', [...scope.personIds])
            .where('kind', '=', 'child')
            .where('date_of_birth', 'is not', null)
            .execute();
    const forms = children
      .map((c) => yearsAfter(new Date(`${c.born}T00:00:00Z`), this.settings.FORMS_KEPT_UNTIL_AGE))
      .concat(payments)
      .sort();
    return { payments_kept_until: payments, forms_kept_until: forms[forms.length - 1] as string };
  }

  /** Every relationship and permission of these people ends, in both directions. */
  private async endAccess(
    trx: Trx,
    scope: PrivacyScope,
    correlationId: string | null,
  ): Promise<void> {
    if (scope.personIds.length === 0) return;
    const ids = [...scope.personIds];
    const by = json(snapshotActor(scope.actor));
    const grants = await trx
      .updateTable('access_grants')
      .set((eb) => ({
        revoked_at: scope.at,
        revoked_by: by,
        revocation_reason: REASON,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('revoked_at', 'is', null)
      .where((eb) => eb.or([eb('actor_person_id', 'in', ids), eb('subject_person_id', 'in', ids)]))
      .returning(['id', 'actor_person_id', 'subject_person_id', 'permission'])
      .execute();
    for (const grant of grants) {
      await this.outbox.enqueue(trx, IdentityEvents.accessGrantRevoked, {
        organizationId: scope.organizationId,
        aggregateType: 'access_grant',
        aggregateId: grant.id,
        payload: {
          grantId: grant.id,
          actorPersonId: grant.actor_person_id,
          subjectPersonId: grant.subject_person_id,
          permission: grant.permission,
          reason: REASON,
        },
        correlationId,
      });
    }
    await trx
      .updateTable('relationships')
      .set((eb) => ({
        status: 'ended',
        ended_at: scope.at,
        ended_reason: REASON,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('status', '<>', 'ended')
      .where((eb) => eb.or([eb('actor_person_id', 'in', ids), eb('subject_person_id', 'in', ids)]))
      .execute();
    // An invitation or claim about them, from them or to them can no longer be used, and its email,
    // if it still waits, is not sent.
    const invitations = await trx
      .updateTable('invitations')
      .set((eb) => ({
        status: 'revoked',
        revoked_at: scope.at,
        revoked_by: by,
        revocation_reason: REASON,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('status', '=', 'pending')
      .where((eb) =>
        eb.or([
          eb('invited_by_person_id', 'in', ids),
          eb('recipient_person_id', 'in', ids),
          eb('scope_person_id', 'in', ids),
        ]),
      )
      .returning('id')
      .execute();
    const claims = await trx
      .updateTable('claims')
      .set((eb) => ({
        status: 'revoked',
        revoked_at: scope.at,
        revoked_by: by,
        revocation_reason: REASON,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('status', '=', 'pending')
      .where('subject_person_id', 'in', ids)
      .returning('id')
      .execute();
    for (const { id } of invitations) {
      await this.codeMails.withdraw(trx, scope.organizationId, 'person_invitation', id);
    }
    for (const { id } of claims) {
      await this.codeMails.withdraw(trx, scope.organizationId, 'claim', id);
    }
  }

  private async retireCareNotes(trx: Trx, scope: PrivacyScope): Promise<void> {
    if (scope.personIds.length === 0) return;
    await trx
      .updateTable('person_care_notes')
      .set((eb) => ({
        status: 'retired',
        retired_at: scope.at,
        retired_by: json(snapshotActor(scope.actor)),
        retired_reason: REASON,
        revision: eb('revision', '+', 1),
      }))
      .where('organization_id', '=', scope.organizationId)
      .where('person_id', 'in', [...scope.personIds])
      .where('status', '=', 'active')
      .execute();
  }

  /** Names, birth dates, contacts, households and sign-ins: identity's own rows. */
  private async removeIdentity(
    trx: Trx,
    scope: PrivacyScope,
    removed: Record<string, number>,
  ): Promise<void> {
    const { organizationId } = scope;
    const count = (table: string, rows: bigint) => {
      if (rows > 0n) removed[table] = (removed[table] ?? 0) + Number(rows);
    };
    if (scope.personIds.length > 0) {
      const ids = [...scope.personIds];
      const contacts = await trx
        .deleteFrom('contact_points')
        .where('organization_id', '=', organizationId)
        .where('person_id', 'in', ids)
        .executeTakeFirst();
      count('contact_points', contacts.numDeletedRows);
      // Who to phone about the child: other people's names and numbers, kept for the child alone.
      const emergency = await trx
        .deleteFrom('person_emergency_contacts')
        .where('organization_id', '=', organizationId)
        .where('person_id', 'in', ids)
        .executeTakeFirst();
      count('person_emergency_contacts', emergency.numDeletedRows);
      const households = await trx
        .deleteFrom('household_memberships')
        .where('organization_id', '=', organizationId)
        .where('person_id', 'in', ids)
        .returning('household_id')
        .execute();
      count('household_memberships', BigInt(households.length));
      if (households.length > 0) {
        // A household nobody belongs to any more keeps no family name.
        const emptied = await trx
          .updateTable('households')
          .set((eb) => ({ name: REMOVED, revision: eb('revision', '+', 1) }))
          .where('organization_id', '=', organizationId)
          .where('id', 'in', [...new Set(households.map((h) => h.household_id))])
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom('household_memberships as m')
                  .select('m.id')
                  .whereRef('m.organization_id', '=', 'households.organization_id')
                  .whereRef('m.household_id', '=', 'households.id'),
              ),
            ),
          )
          .executeTakeFirst();
        count('households', emptied.numUpdatedRows);
      }
      const people = await trx
        .updateTable('persons')
        .set((eb) => ({
          given_name: ERASED_NAME.given,
          family_name: ERASED_NAME.family,
          date_of_birth: null,
          colour: null,
          status: eb
            .case()
            .when('status', '=', 'merged')
            .then(sql.lit('merged' as const))
            .else(sql.lit('inactive' as const))
            .end(),
          erased_at: scope.at,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', 'in', ids)
        .executeTakeFirst();
      count('persons', people.numUpdatedRows);
    }
    if (scope.accountIds.length > 0) {
      // The old sign-in no longer leads here: the same login starts as somebody new.
      const accounts = await trx
        .updateTable('accounts')
        .set((eb) => ({
          issuer: 'erased',
          subject: sql<string>`'erased:' || id::text`,
          status: 'disabled',
          disabled_at: eb.fn.coalesce('disabled_at', sql<Date>`${scope.at}::timestamptz`),
          disabled_reason: REASON,
          revision: eb('revision', '+', 1),
        }))
        .where('organization_id', '=', organizationId)
        .where('id', 'in', [...scope.accountIds])
        .executeTakeFirst();
      count('accounts', accounts.numUpdatedRows);
    }
  }

  /** The email that says it is done; `not_sent` when nothing here sends email or no address is known. */
  private async tell(
    trx: Trx,
    principal: Principal,
    request: PrivacyRequestRow,
    recipientEmail: string | null,
    keep: { payments_kept_until: string; forms_kept_until: string },
    correlationId: string | null,
  ): Promise<CodeEmail> {
    if (!recipientEmail) return NO_CODE_EMAIL;
    const organizationId = request.organization_id;
    const { organizationName } = await this.codeMails.namesFor(trx, organizationId, null);
    return this.codeMails.queuePrivacyAnswer(
      trx,
      principal,
      {
        organizationId,
        requestId: request.id,
        recipientEmail,
        ...privacyRequestFinishedText({
          organizationName,
          outcome: {
            kind: 'deleted',
            who: request.scope,
            paymentsKeptUntil: inWords(keep.payments_kept_until),
            formsKeptUntil: inWords(keep.forms_kept_until),
          },
          answer: null,
        }),
      },
      correlationId,
    );
  }
}

function yearsAfter(from: Date, years: number): string {
  const date = new Date(from);
  date.setUTCFullYear(date.getUTCFullYear() + years);
  return date.toISOString().slice(0, 10);
}

const inWords = (date: string) =>
  new Intl.DateTimeFormat('en-US', { dateStyle: 'long', timeZone: 'UTC' }).format(
    new Date(`${date}T00:00:00Z`),
  );
