/** SPK-UX-010: names and counts in sentences (family walkthrough issues 11 and 17). */
import { countOf, possessive } from '../grammar';

describe('grammar', () => {
  it('SPK-UX-010: the account holder is "Your", never "You\'s"', () => {
    expect(possessive('You')).toBe('Your');
    expect(possessive('Maya')).toBe("Maya's");
    expect(possessive('Maya and Leo')).toBe("Maya and Leo's");
    expect(possessive('Jess')).toBe("Jess'");
  });

  it('SPK-UX-010: one point, two points', () => {
    expect(countOf(1, 'point')).toBe('1 point');
    expect(countOf(0, 'point')).toBe('0 points');
    expect(countOf(3, 'match', 'matches')).toBe('3 matches');
  });
});
