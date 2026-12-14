/**
 * Management walkthrough issues 4 and 7 (SPK-UX-010): the words staff read for values the API
 * keeps as codes, references or JSON.
 */
import { describe, expect, it } from 'vitest';
import { validationWords } from '../../screens/admin/ImportBatchScreen';
import { basisWords } from '../../screens/communications/NotificationScreen';
import { publishRoles } from '../../screens/leagues/RuleSetsScreen';
import { actorPhrase, eventCount } from '../codes';

describe('walkthrough words (issues 4 and 7)', () => {
  it('SPK-UX-010: the import validation summary reads as sentences, never JSON', () => {
    const text = validationWords({
      checksum: { declared: 'abc', computed: 'abc', matches: true },
      rowCount: { declared: 12, staged: 12 },
      controlTotals: { checked: 3, balanced: false, discrepancies: [{ key: 'balance' }] },
      unexpectedNote: 'kept',
    });
    expect(text).toBe(
      'Contents match the extraction · 12 rows staged of 12 declared · Control totals: 1 difference · Unexpected note: kept',
    );
    expect(text).not.toMatch(/[{}"]/u);
  });

  it('SPK-UX-010: "Publish results" names the league manager once', () => {
    expect(publishRoles(['league_manager'])).toBe('League manager');
    expect(publishRoles(['league_manager', 'official'])).toBe('League manager and Official');
    expect(publishRoles([])).toBe('League manager');
  });

  it('SPK-COMMS-006: a recipient basis keeps the role in words and drops a team entry id', () => {
    expect(basisWords('front_desk')).toBe('Front desk');
    expect(basisWords('0192f1a0-0000-7000-8000-0000000000f9')).toBeNull();
    expect(basisWords(null)).toBeNull();
  });

  it('SPK-UX-010: counts and actors read in words inside a sentence', () => {
    expect(eventCount(1)).toBe('1 event');
    expect(eventCount(0)).toBe('0 events');
    expect(actorPhrase('system')).toBe('the system');
    expect(actorPhrase('staff:finance_operator:01a26d66')).toBe('Finance operator');
  });
});
