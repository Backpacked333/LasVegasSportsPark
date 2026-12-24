/**
 * Tour issue 7 (SPK-REG-011, SPK-ENTRY-002): the family's app judges an unsigned waiver as the
 * desk's arrival check does. A waiver whose approved rule only warns clears the child (the desk
 * says "✓ Cleared") and is still asked for; only a blocking one keeps them from checking in.
 */
import { waiverBlocksCheckIn, type TodoItem } from '../../../features/home/todo';
import { READINESS_WORDS, readinessOf } from '../PassPeople';

const LEO = '0192f1a0-0000-7000-8000-00000000c002';

function waiver(status: 'current' | 'missing' | 'lapsed', enforcement: 'warn' | 'block') {
  return {
    policyKey: 'liability',
    status,
    reason: null,
    currentVersion: { policyVersionId: '0192f1a0-0000-7000-8000-00000000e001', version: 1 },
    acceptance: null,
    validUntil: null,
    lapsedAt: null,
    rule: { reacceptOnNewVersion: false, renewEveryMonths: 12, enforcement },
    evaluatedAt: '2026-10-24T12:00:00.000Z',
    title: 'Liability waiver',
    history: [],
    overrides: [],
  };
}

const of = (...waivers: ReturnType<typeof waiver>[]) =>
  ({ personId: LEO, evaluated: true, waivers }) as never;

describe('tour issue 7: an unsigned waiver blocks check-in only when its rule blocks', () => {
  it('the pass clears a child whose unsigned waiver only warns, and says it is not signed', () => {
    expect(readinessOf(of(waiver('missing', 'warn')))).toBe('unsigned');
    expect(READINESS_WORDS.unsigned).toBe('✓ Cleared · ▲ waiver not signed yet');
    expect(readinessOf(of(waiver('missing', 'block')))).toBe('waiver');
    expect(readinessOf(of(waiver('current', 'block')))).toBe('cleared');
    expect(readinessOf(undefined)).toBe('unknown');
    // SPK-REG-011: a waiver nothing the child is in needs holds them at no desk.
    expect(readinessOf(of({ ...waiver('missing', 'block'), needed: false } as never))).toBe(
      'cleared',
    );
  });

  it('Home\'s hero says "can\'t check in" only for a blocking waiver', () => {
    const sign = (enforcement: 'warn' | 'block'): TodoItem =>
      ({
        kind: 'sign',
        id: `sign:${LEO}:liability`,
        personId: LEO,
        title: 'Liability waiver',
        waiver: waiver('missing', enforcement),
      }) as unknown as TodoItem;
    expect([...waiverBlocksCheckIn([sign('warn')])]).toEqual([]);
    expect([...waiverBlocksCheckIn([sign('block')])]).toEqual([LEO]);
  });
});
