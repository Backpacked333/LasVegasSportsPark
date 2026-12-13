/**
 * The review's words for whose place is held and what a line is (family walkthrough issue 17;
 * SPK-UX-010, SPK-REG-006).
 */
import { heldForWords } from '../RegisterFlowScreen';
import { lineLabel } from '../register/ReviewStep';

jest.mock('expo-router', () => ({
  ...jest.requireActual('expo-router'),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));

const line = { lineKind: 'registration', offeringId: 'o', description: 'x' } as never;

describe('review words (family walkthrough issue 17)', () => {
  it('SPK-UX-010: the account holder\'s place is "Your place", never "You\'s place"', () => {
    expect(heldForWords(['You'], 1)).toBe('Your place');
    expect(heldForWords(['Maya'], 2)).toBe("Maya's places");
    expect(heldForWords(['Maya', 'Leo'], 2)).toBe("Maya and Leo's places");
    expect(heldForWords(['Loading name…'], 1)).toBe('The place');
  });

  it('SPK-UX-010: a field rental\'s line is a booking, a program\'s a registration', () => {
    expect(lineLabel(line, () => null, 'rental')).toBe('Booking');
    expect(lineLabel(line, () => null, 'membership')).toBe('Membership');
    expect(lineLabel(line, () => null, 'season')).toBe('Registration');
    expect(lineLabel(line, () => 'Week 2 · Dec 21–24', 'camp')).toBe('Week 2 · Dec 21–24');
  });
});
