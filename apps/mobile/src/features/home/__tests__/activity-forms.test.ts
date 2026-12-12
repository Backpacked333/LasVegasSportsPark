/**
 * Tour issue 4-1 (SPK-REG-009, SPK-REG-011, SPK-ENTRY-004): Dana accepted the liability waiver for
 * Leo while registering him for the camp, and the desk still held him for Junior Skills: that
 * class asks for a form of its own (a policy version on the offering), which a waiver accepted
 * for the family does not cover. The app said "✓ Cleared to play" and asked for nothing. It now
 * asks for the activity's form, names the activity, and the pass and Home say he can't check in
 * until it is signed, as the desk does.
 */
import type { Schema } from '@sportspark/api-client';
import { READINESS_WORDS, readinessOf, readinessWords } from '../../../screens/pass/PassPeople';
import { todoLine } from '../../../screens/home/TodoList';
import { formsBlockCheckIn, missingActivityForms, type ActivityForm } from '../activity-forms';
import { todoItems, waiverBlocksCheckIn } from '../todo';

const LEO = '0192f1a0-0000-7000-8000-00000000c002';
const MAYA = '0192f1a0-0000-7000-8000-00000000c001';
const SKILLS = '0192f1a0-0000-7000-8000-0000000000a1';
const CAMP = '0192f1a0-0000-7000-8000-0000000000a2';
const FORM = '0192f1a0-0000-7000-8000-00000000e009';
const NOW = new Date('2026-12-12T18:20:00.000Z');

function item(personId: string, offeringId: string, start: string, end: string) {
  return {
    id: `enrollment:${personId}:${offeringId}:${start}`,
    personId,
    kind: 'enrollment_session',
    enrollmentId: null,
    sessionBookingId: null,
    bookingKind: null,
    offeringId,
    sessionId: null,
    title: 'Session',
    place: null,
    start,
    end,
    status: 'confirmed',
    facilityId: null,
    timezone: 'America/Los_Angeles',
  } as Schema<'FamilyCalendarItem'>;
}

const offerings = new Map([
  [SKILLS, { name: 'Junior Skills', requiredFormPolicyVersionIds: [FORM] }],
  [CAMP, { name: 'Winter Break Camp', requiredFormPolicyVersionIds: [] }],
]);

describe('tour issue 4-1: forms an activity asks for after registering', () => {
  it("SPK-REG-009: Leo's coming class asks for its own form, unsigned: one row, named with the activity, at its first session", () => {
    const forms = missingActivityForms({
      items: [
        item(LEO, SKILLS, '2026-12-19T19:45:00.000Z', '2026-12-19T20:45:00.000Z'),
        item(LEO, SKILLS, '2026-12-12T19:45:00.000Z', '2026-12-12T20:45:00.000Z'),
        item(LEO, CAMP, '2026-12-21T17:00:00.000Z', '2026-12-21T23:00:00.000Z'),
      ],
      offerings,
      signed: () => false,
      signers: new Set([LEO]),
      titles: new Map([[FORM, 'Liability waiver']]),
      now: NOW,
    });
    expect(forms).toEqual([
      {
        personId: LEO,
        offeringId: SKILLS,
        offeringName: 'Junior Skills',
        policyVersionId: FORM,
        title: 'Liability waiver',
        start: '2026-12-12T19:45:00.000Z',
      },
    ]);
    expect([...formsBlockCheckIn(forms)]).toEqual([LEO]);
  });

  it('SPK-REG-009: nothing is asked once signed, while signatures are unread, for an activity over, or for a child the account may not sign for', () => {
    const coming = item(LEO, SKILLS, '2026-12-12T19:45:00.000Z', '2026-12-12T20:45:00.000Z');
    const base = { offerings, signers: new Set([LEO]), now: NOW };
    expect(missingActivityForms({ ...base, items: [coming], signed: () => true })).toEqual([]);
    expect(missingActivityForms({ ...base, items: [coming], signed: () => null })).toEqual([]);
    const over = item(LEO, SKILLS, '2026-12-12T16:00:00.000Z', '2026-12-12T17:00:00.000Z');
    expect(missingActivityForms({ ...base, items: [over], signed: () => false })).toEqual([]);
    const maya = item(MAYA, SKILLS, '2026-12-12T19:45:00.000Z', '2026-12-12T20:45:00.000Z');
    expect(missingActivityForms({ ...base, items: [maya], signed: () => false })).toEqual([]);
  });

  const form: ActivityForm = {
    personId: LEO,
    offeringId: SKILLS,
    offeringName: 'Junior Skills',
    policyVersionId: FORM,
    title: 'Liability waiver',
    start: '2026-12-12T19:45:00.000Z',
  };

  it("SPK-ENTRY-004: the pass never reads Cleared while today's activity has an unsigned form, even with every waiver accepted", () => {
    const accepted = { personId: LEO, evaluated: true, waivers: [] } as never;
    expect(readinessOf(accepted)).toBe('cleared');
    expect(readinessOf(accepted, [form])).toBe('form');
    expect(readinessWords('form', [form])).toBe('▲ Form needed first · Junior Skills');
    expect(READINESS_WORDS.cleared).toBe('✓ Cleared to play');
  });

  it("SPK-REG-009: Home's To do asks for the form with the activity it belongs to, and it keeps the child from checking in", () => {
    const items = todoItems({
      obligations: [],
      waivers: [],
      forms: [form],
      invitations: [],
      selfId: null,
      now: NOW,
    });
    expect(items).toEqual([
      {
        kind: 'form',
        id: `form:${LEO}:${FORM}`,
        personId: LEO,
        title: 'Liability waiver',
        form,
      },
    ]);
    expect(todoLine(items[0]!, 'Leo', 'America/Los_Angeles', null)).toBe(
      'Leo · ▲ for Junior Skills, needed to check in',
    );
    expect([...waiverBlocksCheckIn(items)]).toEqual([LEO]);
  });
});
