/**
 * Opening the payment provider's page (SPK-PAY-007, §4.13, §4.14): only the page the API named, in
 * the system browser, and coming back is never taken as a payment.
 */
import * as WebBrowser from 'expo-web-browser';
import { mayOpen, openPageOf, takeStarted } from '../cards/card-entry';
import { PAYMENT_RETURN_ADDRESS, hostedCardEntry } from '../cards/hosted-page';

jest.mock('expo-web-browser', () => ({ openAuthSessionAsync: jest.fn() }));
const browser = jest.mocked(WebBrowser.openAuthSessionAsync);

const ORIGIN = 'https://pay.example.test';
const page = (url: string) => ({ type: 'hosted_page' as const, url });
const bank = (url: string) => ({ type: 'authenticate' as const, url });

describe('card entry (SPK-PAY-007)', () => {
  it('§4.13: opens the page in the system browser without keeping cookies, and waits for the app’s own return address', async () => {
    browser.mockResolvedValueOnce({ type: 'success', url: PAYMENT_RETURN_ADDRESS } as never);
    await expect(hostedCardEntry.open(`${ORIGIN}/p/1`, { payment: 'p1' })).resolves.toBe(
      'returned',
    );
    expect(browser).toHaveBeenCalledWith(`${ORIGIN}/p/1`, 'sportspark://payment-return', {
      preferEphemeralSession: true,
    });
    browser.mockResolvedValueOnce({ type: 'cancel' } as never);
    await expect(hostedCardEntry.open(`${ORIGIN}/p/1`, { payment: 'p1' })).resolves.toBe('closed');
  });

  it('§4.14: a card page opens only on the origin the API names, a bank’s page only encrypted', () => {
    expect(mayOpen(page(`${ORIGIN}/p/1#part`), ORIGIN, false)).toBe(true);
    expect(mayOpen(page('HTTPS://PAY.example.test/p/1'), ORIGIN, false)).toBe(true);
    for (const url of [
      'https://pay.example.test.evil.example/p/1',
      'https://pay.example.test@evil.example/p/1',
      'https://pay.example.test:8443/p/1',
      'http://pay.example.test/p/1',
      'https://evil.example/?https://pay.example.test',
      'https://pay.example.test\\@evil.example/',
      'sportspark://payment-return',
      'javascript:alert(1)',
      '',
    ]) {
      expect([url, mayOpen(page(url), ORIGIN, false)]).toEqual([url, false]);
    }
    expect(mayOpen(page(`${ORIGIN}/p/1`), null, false)).toBe(false);
    expect(mayOpen(bank('https://bank.example.test/confirm?id=1'), ORIGIN, false)).toBe(true);
    expect(mayOpen(bank('http://bank.example.test/confirm'), ORIGIN, false)).toBe(false);
    // The computer an app is developed on, never in a build families install.
    expect(mayOpen(page('http://localhost:4010/p/1'), 'http://localhost:4010', true)).toBe(true);
    expect(mayOpen(page('http://localhost:4010/p/1'), 'http://localhost:4010', false)).toBe(false);
  });

  it('the page of a payment just started opens by itself once, and only a card page does', () => {
    openPageOf({ id: 'a', actionRequired: { type: 'hosted_page' } });
    openPageOf({ id: 'b', actionRequired: { type: 'authenticate' } });
    openPageOf({ id: 'c', actionRequired: null });
    expect([takeStarted('a'), takeStarted('a'), takeStarted('b'), takeStarted('c')]).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });
});
