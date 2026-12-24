import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { entryTestApp, family, post, staffMember, type Actor, type Family } from './support';

interface ScannedPerson {
  personId: string;
  careNotes: Array<{ id: string; kind: string; body: string }> | null;
}

/**
 * Care notes on an arrival scan (SPK-ENTRY-004 actionable arrival information; §1.7 operational
 * notes, never a diagnosis; §4.14 protected and audited). The scan still records nobody present.
 */
describe('arrival scan care notes (SPK-ENTRY-004, §4.14)', () => {
  let t: TestApp;
  let desk: Actor;
  let fam: Family;
  let reference: string;

  beforeAll(async () => {
    t = await entryTestApp();
    desk = await staffMember(t, ['front_desk']);
    fam = await family(t, desk);
    const note = await post(t, `/v1/people/${fam.childA}/care-notes`, desk, {
      kind: 'allergy',
      body: 'Peanuts: EpiPen in the kit bag',
    });
    expect(note.status, JSON.stringify(note.body)).toBe(201);
    const issued = await post(t, '/v1/passes', desk, {
      holder: { kind: 'household', householdId: fam.householdId },
    });
    reference = issued.body.reference as string;
  });
  afterAll(async () => {
    await t.close();
  });

  const scan = (actor: Actor) =>
    t.http.post('/v1/passes/scan').set(actor.header).send({ reference, facilityId: t.facilityId });

  it('SPK-ENTRY-004: the front desk scan shows the care note of the child it belongs to and audits that view', async () => {
    const result = await scan(desk);
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const people = result.body.people as ScannedPerson[];
    const ava = people.find((p) => p.personId === fam.childA)!;
    const ben = people.find((p) => p.personId === fam.childB)!;
    expect(ava.careNotes).toEqual([
      expect.objectContaining({ kind: 'allergy', body: 'Peanuts: EpiPen in the kit bag' }),
    ]);
    expect(ben.careNotes).toEqual([]);
    expect(result.body.recorded).toBe('nothing');
    const audits = await t.db
      .selectFrom('audit_records')
      .select(['target_id', 'details'])
      .where('action', '=', 'identity.read_care_notes')
      .execute();
    expect(audits.map((a) => a.target_id)).toEqual([fam.childA]);
    expect(audits[0]?.details).toMatchObject({ via: 'entry.scan_pass', facilityId: t.facilityId });
  });

  it('§4.14: a desk role that may scan but not read care notes gets null, and nothing is audited as read', async () => {
    const league = await staffMember(t, ['league_manager']);
    const before = await t.db
      .selectFrom('audit_records')
      .select('id')
      .where('action', '=', 'identity.read_care_notes')
      .execute();
    const result = await scan(league);
    expect(result.status).toBe(200);
    for (const person of result.body.people as ScannedPerson[]) {
      expect(person.careNotes).toBeNull();
    }
    expect(JSON.stringify(result.body)).not.toContain('Peanuts');
    const after = await t.db
      .selectFrom('audit_records')
      .select('id')
      .where('action', '=', 'identity.read_care_notes')
      .execute();
    expect(after.length).toBe(before.length);
  });

  it('§4.3: a front desk scoped to another facility cannot scan here at all', async () => {
    const elsewhere = await staffMember(t, ['front_desk'], {
      facilityIds: ['018f0000-0000-7000-8000-000000000001'],
    });
    const result = await scan(elsewhere);
    expect(result.status).toBe(403);
  });

  describe('care notes the family left off the check-in flags (SPK-IAM-009, proposed amendment PA-21)', () => {
    let quietNoteId: string;
    const readAudits = async () =>
      (
        await t.db
          .selectFrom('audit_records')
          .select(['target_id', 'details'])
          .where('action', '=', 'identity.read_care_notes')
          .execute()
      ).map((a) => ({ target: a.target_id, notes: (a.details as { notes: string[] }).notes }));

    it('SPK-IAM-009: with the rule on, the scan shows only the notes that flag, and audits only those as read', async () => {
      await t.enableCapability('care_note_flags');
      const quiet = await post(t, `/v1/people/${fam.childA}/care-notes`, desk, {
        kind: 'care_instruction',
        body: 'Asthma when it is very hot',
        flagAtCheckIn: false,
      });
      expect(quiet.status, JSON.stringify(quiet.body)).toBe(201);
      quietNoteId = quiet.body.id as string;
      // a child whose only note does not flag shows no pill, and no read is recorded for them
      const only = await post(t, `/v1/people/${fam.childB}/care-notes`, desk, {
        kind: 'care_instruction',
        body: 'Shy with new coaches',
        flagAtCheckIn: false,
      });
      expect(only.status).toBe(201);

      const before = (await readAudits()).length;
      const result = await scan(desk);
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      const people = result.body.people as ScannedPerson[];
      expect(people.find((p) => p.personId === fam.childA)?.careNotes).toEqual([
        expect.objectContaining({ kind: 'allergy', flagAtCheckIn: true }),
      ]);
      expect(people.find((p) => p.personId === fam.childB)?.careNotes).toEqual([]);
      expect(JSON.stringify(result.body)).not.toContain('Asthma');
      expect(JSON.stringify(result.body)).not.toContain('Shy');
      const added = (await readAudits()).slice(before);
      expect(added.map((a) => a.target)).toEqual([fam.childA]);
      expect(added[0]?.notes).not.toContain(quietNoteId);
    });

    it('SPK-IAM-009: the note left off the scan is still read, audited, on the person record', async () => {
      const full = await t.http.get(`/v1/people/${fam.childA}/care-notes`).set(desk.header);
      expect(full.status).toBe(200);
      expect(
        (full.body.notes as Array<{ id: string; flagAtCheckIn: boolean }>).find(
          (n) => n.id === quietNoteId,
        ),
      ).toMatchObject({ flagAtCheckIn: false });
      expect((await readAudits()).at(-1)?.notes).toContain(quietNoteId);
    });
  });
});
