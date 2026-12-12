import { newId } from '@sportspark/contracts';
import { isCheckViolation, pgErrorCode } from '@sportspark/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import {
  authHeaderForPerson,
  createAccountFixture,
  createOrganizationPeople,
  createPersonFixture,
  type OrganizationPeople,
} from '../testing/identity-fixtures';

const key = () => `k-${newId()}`;
const caught = (promise: Promise<unknown>): Promise<unknown> => promise.catch((e: unknown) => e);
type Header = { Authorization: string };

/**
 * Proposed amendment PA-21 (migration 0182; redesign handoff M 3e, M 3h, M 5c):
 * - SPK-IAM-008, capability `person_colours` (DEC-125): the family chooses a person's colour.
 * - SPK-IAM-009, capability `care_note_flags` (DEC-126): each care note says whether it flags at
 *   check-in.
 * Both are off by default; with a switch off nothing about today's behaviour changes.
 */
describe('a chosen person colour and care-note check-in flags (SPK-IAM-008, SPK-IAM-009, PA-21)', () => {
  let t: TestApp;
  let cast: OrganizationPeople;
  let guardian: Header;
  let desk: Header;
  let stranger: Header;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-12-12T20:00:00Z',
    });
    cast = await createOrganizationPeople(t, { staffRoles: ['front_desk'] });
    guardian = await authHeaderForPerson(t, cast.adult.personId);
    desk = await authHeaderForPerson(t, cast.staff.personId);
    const other = await createPersonFixture(t, { kind: 'adult' });
    await createAccountFixture(t, { personId: other });
    stranger = await authHeaderForPerson(t, other);
  });
  afterAll(async () => {
    await t.close();
  });

  const child = () => cast.child.personId;
  const patchPerson = (body: Record<string, unknown>, as: Header = guardian, id = child()) =>
    t.http.patch(`/v1/people/${id}`).set(as).set('Idempotency-Key', key()).send(body);
  const revisionOf = async (id = child()) =>
    (
      await t.db
        .selectFrom('persons')
        .select('revision')
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).revision;
  const names = (as: Header = guardian) =>
    t.http.get('/v1/person-names').query({ ids: child() }).set(as);
  const record = (body: Record<string, unknown>, as: Header = guardian) =>
    t.http
      .post(`/v1/people/${child()}/care-notes`)
      .set(as)
      .set('Idempotency-Key', key())
      .send(body);
  const setFlag = (id: string, body: Record<string, unknown>, as: Header = guardian) =>
    t.http
      .post(`/v1/care-notes/${id}/check-in-flag`)
      .set(as)
      .set('Idempotency-Key', key())
      .send(body);

  describe('with the capabilities off (ADR-002)', () => {
    it('SPK-IAM-008: no colour is stored or read; choosing one is refused CAPABILITY_DISABLED; an edit that names none still works', async () => {
      expect((await names().expect(200)).body.items[0]).toMatchObject({ colour: null });
      const refused = await patchPerson({ colour: 'teal', expectedRevision: await revisionOf() });
      expect(refused.status, JSON.stringify(refused.body)).toBe(403);
      expect(refused.body.details).toMatchObject({
        code: 'CAPABILITY_DISABLED',
        capability: 'person_colours',
      });
      const created = await t.http
        .post('/v1/people')
        .set(guardian)
        .set('Idempotency-Key', key())
        .send({
          kind: 'child',
          givenName: 'Sofia',
          familyName: 'Sample',
          dateOfBirth: '2019-05-01',
          colour: 'orange',
        });
      expect(created.status).toBe(403);
      expect(created.body.details).toMatchObject({ capability: 'person_colours' });
      // a form that echoes "no colour" changes nothing and is not refused
      const echoed = await patchPerson({
        givenName: 'Maya',
        colour: null,
        expectedRevision: await revisionOf(),
      });
      expect(echoed.status, JSON.stringify(echoed.body)).toBe(200);
      expect(echoed.body).toMatchObject({ givenName: 'Maya', colour: null });
    });

    it('SPK-IAM-009: a note flags at check-in; leaving it off, or changing the flag, is refused CAPABILITY_DISABLED', async () => {
      const note = await record({ kind: 'allergy', body: 'Peanuts' });
      expect(note.status, JSON.stringify(note.body)).toBe(201);
      expect(note.body).toMatchObject({ flagAtCheckIn: true, revision: 1 });
      const unflagged = await record({
        kind: 'care_instruction',
        body: 'Inhaler',
        flagAtCheckIn: false,
      });
      expect(unflagged.status).toBe(403);
      expect(unflagged.body.details).toMatchObject({ capability: 'care_note_flags' });
      const changed = await setFlag(note.body.id, { flagAtCheckIn: false, expectedRevision: 1 });
      expect(changed.status).toBe(403);
      expect(changed.body.details).toMatchObject({ code: 'CAPABILITY_DISABLED' });
      // an outsider learns nothing, switch or not
      const outsider = await setFlag(
        note.body.id,
        { flagAtCheckIn: false, expectedRevision: 1 },
        stranger,
      );
      expect(outsider.status).toBe(404);
    });
  });

  describe('with the capabilities on', () => {
    beforeAll(async () => {
      await t.enableCapability('person_colours');
      await t.enableCapability('care_note_flags');
    });

    it('SPK-IAM-008: a guardian chooses one of the five colours with the record revision; it reads back on the person and with the names; null clears it', async () => {
      const revision = await revisionOf();
      const stale = await patchPerson({ colour: 'teal', expectedRevision: revision + 5 });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('STALE_REVISION');
      const unknown = await patchPerson({ colour: 'crimson', expectedRevision: revision });
      expect(unknown.status).toBe(400);

      const chosen = await patchPerson({ colour: 'teal', expectedRevision: revision });
      expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
      expect(chosen.body).toMatchObject({ colour: 'teal', revision: revision + 1 });
      expect((await names().expect(200)).body.items[0]).toMatchObject({
        personId: child(),
        colour: 'teal',
      });
      const detail = await t.http.get(`/v1/people/${child()}`).set(guardian).expect(200);
      expect(detail.body.colour).toBe('teal');
      // staff who see the person see the same colour
      expect((await names(desk).expect(200)).body.items[0]).toMatchObject({ colour: 'teal' });

      const audit = await t.db
        .selectFrom('audit_records')
        .select(['details', 'after_revision'])
        .where('action', '=', 'identity.update_person')
        .where('target_id', '=', child())
        .execute();
      expect(audit.find((a) => a.after_revision === revision + 1)?.details).toMatchObject({
        fields: ['colour'],
      });

      const cleared = await patchPerson({ colour: null, expectedRevision: revision + 1 });
      expect(cleared.status).toBe(200);
      expect(cleared.body.colour).toBeNull();
    });

    it('SPK-IAM-008: a new child may be given a colour when created; a person the caller may not change is "not found"', async () => {
      const created = await t.http
        .post('/v1/people')
        .set(guardian)
        .set('Idempotency-Key', key())
        .send({
          kind: 'child',
          givenName: 'Sofia',
          familyName: 'Sample',
          dateOfBirth: '2019-05-01',
          colour: 'orange',
        });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(created.body.colour).toBe('orange');
      const refused = await patchPerson(
        { colour: 'blue', expectedRevision: await revisionOf() },
        stranger,
      );
      expect(refused.status).toBe(404);
    });

    it('SPK-IAM-008: the database stores only the five named colours', async () => {
      const error = await caught(
        t.db
          .updateTable('persons')
          .set({ colour: 'crimson' as never })
          .where('id', '=', child())
          .execute(),
      );
      expect(isCheckViolation(error)).toBe(true);
    });

    it('SPK-IAM-009: a guardian records a note that does not flag, and changes the flag of an active note with its revision; the text never changes and stays out of the audit log', async () => {
      const quiet = await record({
        kind: 'care_instruction',
        body: 'Asthma when it is very hot. Inhaler in the bag.',
        flagAtCheckIn: false,
      });
      expect(quiet.status, JSON.stringify(quiet.body)).toBe(201);
      expect(quiet.body).toMatchObject({ flagAtCheckIn: false, revision: 1 });

      const stale = await setFlag(quiet.body.id, { flagAtCheckIn: true, expectedRevision: 7 });
      expect(stale.status).toBe(409);
      const flagged = await setFlag(quiet.body.id, { flagAtCheckIn: true, expectedRevision: 1 });
      expect(flagged.status, JSON.stringify(flagged.body)).toBe(200);
      expect(flagged.body).toMatchObject({
        flagAtCheckIn: true,
        revision: 2,
        body: 'Asthma when it is very hot. Inhaler in the bag.',
      });
      const list = await t.http.get(`/v1/people/${child()}/care-notes`).set(guardian).expect(200);
      expect(
        list.body.notes.map((n: { kind: string; flagAtCheckIn: boolean }) => [
          n.kind,
          n.flagAtCheckIn,
        ]),
      ).toEqual([
        ['allergy', true],
        ['care_instruction', true],
      ]);

      const audits = await t.db
        .selectFrom('audit_records')
        .select(['details', 'before_revision', 'after_revision'])
        .where('action', '=', 'identity.manage_care_notes')
        .where('target_id', '=', quiet.body.id)
        .execute();
      expect(audits.map((a) => a.details)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ operation: 'record', flagAtCheckIn: false }),
          expect.objectContaining({ operation: 'check_in_flag', flagAtCheckIn: true }),
        ]),
      );
      expect(JSON.stringify(audits)).not.toContain('Asthma');
      // staff who manage care notes may change it too; someone else may not see the note exists
      const byDesk = await setFlag(
        quiet.body.id,
        { flagAtCheckIn: false, expectedRevision: 2 },
        desk,
      );
      expect(byDesk.status).toBe(200);
      const outsider = await setFlag(
        quiet.body.id,
        { flagAtCheckIn: true, expectedRevision: 3 },
        stranger,
      );
      expect(outsider.status).toBe(404);
    });

    it('SPK-IAM-009, §4.7: a retired note keeps its flag: the command is refused and the database refuses the change too', async () => {
      const note = await record({ kind: 'allergy', body: 'Bees' });
      const retired = await t.http
        .post(`/v1/care-notes/${note.body.id}/retire`)
        .set(guardian)
        .set('Idempotency-Key', key())
        .send({ reason: 'No longer applies', expectedRevision: 1 });
      expect(retired.status).toBe(200);
      const refused = await setFlag(note.body.id, { flagAtCheckIn: false, expectedRevision: 2 });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('INVALID_TRANSITION');
      const error = await caught(
        t.db
          .updateTable('person_care_notes')
          .set({ flag_at_check_in: false })
          .where('id', '=', note.body.id)
          .execute(),
      );
      expect(pgErrorCode(error)).toBe('P0001');
    });
  });
});
