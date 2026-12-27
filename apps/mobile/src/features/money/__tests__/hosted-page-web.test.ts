/**
 * The provider's page for the app in a browser (SPK-PAY-007, §4.11, §4.14; ADR-010): the same tab
 * goes there, nothing about a payment is kept, and a card remembers only where it was asked for.
 */
import { browserPage } from '../../../session/browser/environment';
import { CARD_PLACE_STORAGE_KEY, hostedCardEntry, takeCardPlace } from '../cards/hosted-page.web';

const SITE = 'https://play.example.test';
const PAGE = 'https://pay.example.test/p/1';
const CARD = '0192f1a0-0000-7000-8000-00000000c4a1';
const kept = new Map<string, string>();
let shownAgain: () => void;
const stopped = jest.fn();
const visit = jest.spyOn(browserPage, 'visit').mockImplementation(() => undefined);
const href = jest.spyOn(browserPage, 'href');
const storage = jest.spyOn(browserPage, 'storage');

beforeEach(() => {
  jest.clearAllMocks();
  kept.clear();
  href.mockReturnValue(`${SITE}/registration/start/1?step=review#x`);
  storage.mockReturnValue({
    getItem: (key) => kept.get(key) ?? null,
    setItem: (key, value) => void kept.set(key, value),
    removeItem: (key) => void kept.delete(key),
  });
  jest.spyOn(browserPage, 'onShownAgain').mockImplementation((shown) => {
    shownAgain = shown;
    return stopped;
  });
});

describe('the card page in a browser (SPK-PAY-007, ADR-010)', () => {
  it('goes to the page in the same tab, and stepping back counts as closing it', async () => {
    const open = hostedCardEntry.open(PAGE, { payment: 'p1' });
    expect(visit).toHaveBeenCalledWith(PAGE);
    expect(kept.size).toBe(0);
    shownAgain();
    await expect(open).resolves.toBe('closed');
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it('SPK-PAY-017: a card remembers the place it was asked for, once and for that card only', () => {
    void hostedCardEntry.open(PAGE, { card: CARD });
    expect(JSON.parse(kept.get(CARD_PLACE_STORAGE_KEY) as string)).toEqual({
      card: CARD,
      at: '/registration/start/1?step=review',
    });
    expect(takeCardPlace(CARD)).toBe('/registration/start/1?step=review');
    expect(takeCardPlace(CARD)).toBeNull();
    void hostedCardEntry.open(PAGE, { card: CARD });
    expect(takeCardPlace('another')).toBeNull();
    expect(kept.size).toBe(0);
  });

  it('§4.14: never another site’s address, and refused storage does not stop the visit', () => {
    for (const at of ['//evil.example', 'https://evil.example', '/\\evil.example', 7, null]) {
      kept.set(CARD_PLACE_STORAGE_KEY, JSON.stringify({ card: CARD, at }));
      expect(takeCardPlace(CARD)).toBeNull();
    }
    kept.set(CARD_PLACE_STORAGE_KEY, '{broken');
    expect(takeCardPlace(CARD)).toBeNull();
    storage.mockReturnValue({
      getItem: () => null,
      removeItem: () => undefined,
      setItem: () => {
        throw new Error('full');
      },
    });
    void hostedCardEntry.open(PAGE, { card: CARD });
    expect(visit).toHaveBeenCalledWith(PAGE);
    storage.mockReturnValue(null);
    void hostedCardEntry.open(PAGE, { card: CARD });
    expect(takeCardPlace(CARD)).toBeNull();
  });
});
