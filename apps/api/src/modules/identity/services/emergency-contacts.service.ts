import { Inject, Injectable } from '@nestjs/common';
import {
  errors,
  newId,
  type EmergencyContact,
  type EmergencyContacts,
  type Principal,
  type PutEmergencyContactsInput,
} from '@sportspark/contracts';
import { isUniqueViolation, json } from '@sportspark/db';
import {
  AuditWriter,
  AuthorizationService,
  CLOCK,
  UnitOfWork,
  snapshotActor,
  type Clock,
  type Trx,
} from '../../../kernel';
import { IdentityActions } from '../identity.actions';
import type { CareNoteReadContext } from './care-notes.service';
import { guardiansOf } from './guardians';
import { PeopleService } from './people.service';
import { RelationshipAuthority } from './relationship-authority.service';

/** An adult of the family with a phone, for somebody who has to reach the family now. */
export interface GuardianToCall {
  personId: string;
  givenName: string;
  displayName: string;
  phone: string | null;
  mayCollect: boolean;
  /** False for another adult the family named: they may collect the child, not hear all about it. */
  isGuardian: boolean;
}

/** One line of a printed list: a participant and at most two numbers to phone about them. */
export interface PersonOnPaper {
  personId: string;
  displayName: string;
  kind: 'adult' | 'child';
  phones: {
    name: string;
    phone: string;
    relation: 'guardian' | 'emergency_contact' | 'participant';
  }[];
}

export interface PeopleToCall {
  guardians: GuardianToCall[];
  emergencyContacts: Omit<EmergencyContact, 'position'>[];
}

interface StoredList {
  revision: number;
  updatedAt: Date | null;
  contacts: EmergencyContact[];
}

/**
 * Who to phone about a child (migration 0146; SPK-IAM-001, SPK-ENTRY-004, §4.14). A guardian who
 * may register the child, or desk staff, keeps up to two people with a name, a phone number and who
 * they are to the child. Being on the list gives nobody a permission: collecting the child stays
 * with the family's `collect` permission (SPK-ENTRY-007).
 *
 * The list is replaced as a whole under its revision (§4.9). A name or phone number is never
 * written to the audit log: the record says who changed or read the list, and how many are on it.
 * After a merge the survivor's own list counts; while it has none, the merged record's is shown.
 */
@Injectable()
export class EmergencyContactsService {
  constructor(
    @Inject(CLOCK) private readonly clock: Clock,
    private readonly uow: UnitOfWork,
    private readonly authorization: AuthorizationService,
    private readonly audit: AuditWriter,
    private readonly people: PeopleService,
    private readonly authority: RelationshipAuthority,
  ) {}

  /** GET /v1/people/{id}/emergency-contacts. */
  async get(
    principal: Principal,
    personId: string,
    correlationId: string | null,
  ): Promise<EmergencyContacts> {
    const organizationId = this.organizationOf(principal);
    await this.require(principal, IdentityActions.readEmergencyContacts, organizationId, personId);
    return this.uow.run(async ({ trx }) => {
      await this.requireChild(trx, organizationId, personId);
      const list = await this.load(trx, organizationId, personId);
      if (principal.kind === 'staff') {
        await this.recordRead(trx, principal, organizationId, personId, list.contacts.length, {
          via: 'person_record',
          correlationId,
        });
      }
      return this.present(personId, list);
    });
  }

  /** PUT /v1/people/{id}/emergency-contacts: the whole list, under its revision. */
  async replace(
    principal: Principal,
    personId: string,
    input: PutEmergencyContactsInput,
    correlationId: string | null,
  ): Promise<EmergencyContacts> {
    const organizationId = this.organizationOf(principal);
    await this.require(
      principal,
      IdentityActions.manageEmergencyContacts,
      organizationId,
      personId,
    );
    return this.uow.run(async ({ trx }) => {
      await this.requireChild(trx, organizationId, personId);
      const now = this.clock.now();
      const current = await trx
        .selectFrom('person_emergency_contact_lists')
        .select('revision')
        .where('organization_id', '=', organizationId)
        .where('person_id', '=', personId)
        .forUpdate()
        .executeTakeFirst();
      const revision = current?.revision ?? 0;
      if (input.expectedRevision !== revision) {
        throw errors.staleRevision(input.expectedRevision, revision);
      }
      const next = revision + 1;
      const actor = {
        updated_by: json(snapshotActor(principal)),
        updated_by_person_id: principal.personId,
        updated_at: now,
      };
      if (current) {
        await trx
          .updateTable('person_emergency_contact_lists')
          .set({ ...actor, revision: next })
          .where('organization_id', '=', organizationId)
          .where('person_id', '=', personId)
          .execute();
        await trx
          .deleteFrom('person_emergency_contacts')
          .where('organization_id', '=', organizationId)
          .where('person_id', '=', personId)
          .execute();
      } else {
        try {
          await trx
            .insertInto('person_emergency_contact_lists')
            .values({ organization_id: organizationId, person_id: personId, ...actor })
            .execute();
        } catch (error) {
          // §4.9: the other guardian saved the first list at the same moment.
          if (isUniqueViolation(error)) throw errors.staleRevision(0, 1);
          throw error;
        }
      }
      if (input.contacts.length > 0) {
        await trx
          .insertInto('person_emergency_contacts')
          .values(
            input.contacts.map((c, i) => ({
              id: newId(),
              organization_id: organizationId,
              person_id: personId,
              position: i + 1,
              name: c.name,
              phone: c.phone,
              relationship: c.relationship,
            })),
          )
          .execute();
      }
      await this.audit.record(trx, {
        organizationId,
        actor: principal,
        action: IdentityActions.manageEmergencyContacts.id,
        targetType: 'person',
        targetId: personId,
        beforeRevision: revision === 0 ? null : revision,
        afterRevision: next,
        reason: input.reason ?? null,
        correlationId,
        // §4.14: names and numbers stay out of the audit log; the list itself is the record.
        details: { contacts: input.contacts.length },
      });
      return this.present(personId, await this.load(trx, organizationId, personId));
    });
  }

  /**
   * Everybody to phone about a child, for a read another module authorizes (the assigned coach or
   * the desk on the activity's day), written to the audit log in the caller's transaction. Guardians
   * are the adults who hold `collect` or `receive_messages` over the child now; an adult whose access
   * a review has paused is not among them (SPK-IAM-005).
   */
  async peopleToCallIn(
    trx: Trx,
    principal: Principal,
    personId: string,
    context: CareNoteReadContext,
    correlationId: string | null,
  ): Promise<PeopleToCall> {
    const organizationId = this.organizationOf(principal);
    const collectors = new Set(
      await this.authority.actorsWithPermission(organizationId, personId, 'collect', trx),
    );
    const reached = await this.authority.actorsWithPermission(
      organizationId,
      personId,
      'receive_messages',
      trx,
    );
    const ids = [...new Set([...collectors, ...reached])].filter((id) => id !== personId);
    const names = await this.people.displayNames(organizationId, ids, trx);
    const phones = await this.phonesOf(trx, organizationId, ids);
    const parents = new Set(
      (await guardiansOf(trx, organizationId, [personId], this.clock.now())).get(personId),
    );
    const guardians = ids
      .flatMap((id) => {
        const name = names.get(id);
        if (!name) return [];
        return [
          {
            personId: id,
            givenName: name.givenName,
            displayName: name.displayName,
            phone: phones.get(id) ?? null,
            mayCollect: collectors.has(id),
            isGuardian: parents.has(id),
          },
        ];
      })
      // A parent or guardian first, then somebody who can be phoned, then by name.
      .sort(
        (a, b) =>
          Number(b.isGuardian) - Number(a.isGuardian) ||
          Number(b.phone !== null) - Number(a.phone !== null) ||
          a.displayName.localeCompare(b.displayName),
      );
    const list = await this.load(trx, organizationId, personId);
    await this.recordRead(trx, principal, organizationId, personId, list.contacts.length, {
      ...context,
      guardians: guardians.length,
      correlationId,
    });
    return {
      guardians,
      emergencyContacts: list.contacts.map(({ name, phone, relationship }) => ({
        name,
        phone,
        relationship,
      })),
    };
  }

  /**
   * The same people for a whole list at once, for the desk's paper list (§4.15): a child's first
   * guardian with a phone (a parent before another adult the family named, one who may collect the
   * child before one who may not) and first emergency
   * contact, an adult's own number. One audit record names every person whose numbers were read, by
   * id only.
   */
  async forPaperIn(
    trx: Trx,
    principal: Principal,
    personIds: readonly string[],
    context: CareNoteReadContext & { referenceType: string; referenceId: string },
    correlationId: string | null,
  ): Promise<PersonOnPaper[]> {
    const organizationId = this.organizationOf(principal);
    const ids = [...new Set(personIds)];
    if (ids.length === 0) return [];
    const persons = await this.people.loadPersons(trx, organizationId, ids);
    const adultsOf = new Map<string, string[]>();
    const parentsOf = await guardiansOf(trx, organizationId, ids, this.clock.now());
    const listOf = new Map<string, StoredList>();
    for (const id of ids) {
      if (persons.get(id)?.kind !== 'child') continue;
      const collect = await this.authority.actorsWithPermission(organizationId, id, 'collect', trx);
      const reached = await this.authority.actorsWithPermission(
        organizationId,
        id,
        'receive_messages',
        trx,
      );
      // One number fits on paper: a parent comes first, and an adult who may collect the child before
      // one who only gets messages, or whose pickup is on hold (SPK-IAM-005).
      const parents = parentsOf.get(id) ?? [];
      adultsOf.set(
        id,
        [...new Set([...[...collect].sort(), ...[...reached].sort()])]
          .filter((a) => a !== id)
          .sort((a, b) => Number(parents.includes(b)) - Number(parents.includes(a))),
      );
      listOf.set(id, await this.load(trx, organizationId, id));
    }
    const everybody = [...new Set([...ids, ...[...adultsOf.values()].flat()])];
    const names = await this.people.displayNames(organizationId, everybody, trx);
    const phones = await this.phonesOf(trx, organizationId, everybody);
    const lines = ids.flatMap((id): PersonOnPaper[] => {
      const name = names.get(id);
      const kind = persons.get(id)?.kind;
      if (!name || !kind) return [];
      const numberOf = (
        personId: string,
        relation: 'guardian' | 'participant',
      ): PersonOnPaper['phones'] => {
        const phone = phones.get(personId);
        const who = names.get(personId);
        return phone && who ? [{ name: who.displayName, phone, relation }] : [];
      };
      const numbers =
        kind === 'child'
          ? [
              ...(adultsOf.get(id) ?? []).flatMap((a) => numberOf(a, 'guardian')).slice(0, 1),
              ...(listOf.get(id)?.contacts ?? []).slice(0, 1).map((c) => ({
                name: `${c.name} (${c.relationship})`,
                phone: c.phone,
                relation: 'emergency_contact' as const,
              })),
            ]
          : numberOf(id, 'participant');
      return [{ personId: id, displayName: name.displayName, kind, phones: numbers }];
    });
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: IdentityActions.readEmergencyContacts.id,
      targetType: context.referenceType,
      targetId: context.referenceId,
      correlationId,
      details: { ...context, personIds: lines.map((l) => l.personId) },
    });
    return lines.sort((a, b) => a.displayName.localeCompare(b.displayName));
  }

  /**
   * Which of the given people are children, and whether each has an emergency contact on file. An
   * adult answers for themselves and is left out. For desk lists; no name and no number.
   */
  async childrenWithContactsIn(
    trx: Trx,
    organizationId: string,
    personIds: readonly string[],
  ): Promise<Map<string, boolean>> {
    if (personIds.length === 0) return new Map();
    const resolving = await this.people.personIdsResolvingToMany(organizationId, personIds, trx);
    const all = [...new Set([...personIds, ...[...resolving.values()].flat()])];
    const children = new Set(
      [...(await this.people.loadPersons(trx, organizationId, all))]
        .filter(([, person]) => person.kind === 'child')
        .map(([id]) => id),
    );
    const having = new Set(
      (
        await trx
          .selectFrom('person_emergency_contacts')
          .select('person_id')
          .distinct()
          .where('organization_id', '=', organizationId)
          .where('person_id', 'in', all)
          .execute()
      ).map((r) => r.person_id),
    );
    return new Map(
      personIds
        .filter((id) => children.has(id))
        .map((id) => [id, (resolving.get(id) ?? [id]).some((known) => having.has(known))]),
    );
  }

  /** The phone number each person is reached on: the primary one, else a verified one, else any. */
  private async phonesOf(
    trx: Trx,
    organizationId: string,
    personIds: readonly string[],
  ): Promise<Map<string, string>> {
    if (personIds.length === 0) return new Map();
    const rows = await trx
      .selectFrom('contact_points')
      .select(['person_id', 'value', 'is_primary', 'verified_at', 'created_at'])
      .where('organization_id', '=', organizationId)
      .where('person_id', 'in', [...personIds])
      .where('kind', '=', 'phone')
      .orderBy('is_primary', 'desc')
      .orderBy((eb) => eb('verified_at', 'is', null))
      .orderBy('created_at')
      .orderBy('id')
      .execute();
    const phones = new Map<string, string>();
    for (const row of rows) {
      if (!phones.has(row.person_id)) phones.set(row.person_id, row.value);
    }
    return phones;
  }

  private async load(trx: Trx, organizationId: string, personId: string): Promise<StoredList> {
    const ids = await this.people.personIdsResolvingTo(organizationId, personId, trx);
    const lists = await trx
      .selectFrom('person_emergency_contact_lists')
      .select(['person_id', 'revision', 'updated_at'])
      .where('organization_id', '=', organizationId)
      .where('person_id', 'in', ids.length > 0 ? ids : [personId])
      .orderBy('updated_at', 'desc')
      .execute();
    const own = lists.find((l) => l.person_id === personId);
    const shown = own ?? lists[0];
    if (!shown) return { revision: 0, updatedAt: null, contacts: [] };
    const contacts = await trx
      .selectFrom('person_emergency_contacts')
      .select(['position', 'name', 'phone', 'relationship'])
      .where('organization_id', '=', organizationId)
      .where('person_id', '=', shown.person_id)
      .orderBy('position')
      .execute();
    return {
      // A merged record's list is shown, and the survivor's own first save starts at 0.
      revision: own?.revision ?? 0,
      updatedAt: new Date(shown.updated_at),
      contacts,
    };
  }

  private present(personId: string, list: StoredList): EmergencyContacts {
    return {
      personId,
      contacts: list.contacts,
      revision: list.revision,
      updatedAt: list.updatedAt?.toISOString() ?? null,
    };
  }

  private async recordRead(
    trx: Trx,
    principal: Principal,
    organizationId: string,
    personId: string,
    contacts: number,
    context: Record<string, unknown> & { correlationId: string | null },
  ): Promise<void> {
    const { correlationId, ...details } = context;
    await this.audit.record(trx, {
      organizationId,
      actor: principal,
      action: IdentityActions.readEmergencyContacts.id,
      targetType: 'person',
      targetId: personId,
      correlationId,
      details: { ...details, contacts },
    });
  }

  private async requireChild(trx: Trx, organizationId: string, personId: string): Promise<void> {
    const person = await this.people.findPerson(organizationId, personId, trx);
    if (!person) throw errors.protectedNotFound('person');
    if (person.status !== 'active') {
      throw errors.validation('Emergency contacts are kept on an active record.', {
        status: person.status,
        canonicalPersonId: person.canonicalPersonId,
      });
    }
    if (person.kind !== 'child') {
      throw errors.validation('Emergency contacts are kept for a child.', { code: 'not_a_child' });
    }
  }

  private async require(
    principal: Principal,
    action: (typeof IdentityActions)['readEmergencyContacts' | 'manageEmergencyContacts'],
    organizationId: string,
    personId: string,
  ): Promise<void> {
    await this.authorization.require(principal, action, {
      type: 'person',
      id: personId,
      organizationId,
      subjectPersonIds: [personId],
      protected: true,
    });
  }

  private organizationOf(principal: Principal): string {
    if (!principal.organizationId) throw errors.authenticationRequired();
    return principal.organizationId;
  }
}
