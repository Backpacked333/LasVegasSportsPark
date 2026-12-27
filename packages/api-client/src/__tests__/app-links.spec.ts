import { describe, expect, it } from 'vitest';
import { appLink } from '../app-links';

const ID = '0192f1a0-0000-7000-8000-00000000c001';
const token = 'AbCdEfGhIjKlMnOpQrStUvWxYz_0123456789-abcd';

describe('SCR-C-39: links into the customer app', () => {
  it('§4.14: a web link keeps the one-time code out of everything a server sees', () => {
    const link = new URL(appLink({ to: 'invitation', id: ID, token }, 'links.example.org'));
    expect(link.origin + link.pathname).toBe('https://links.example.org/link/');
    expect(Object.fromEntries(link.searchParams)).toEqual({ to: 'invitation', id: ID });
    expect(link.hash).toBe(`#token=${token}`);
  });

  it('has no fragment when there is nothing secret to say', () => {
    expect(appLink({ to: 'activity', id: ID }, 'links.example.org')).toBe(
      `https://links.example.org/link/?to=activity&id=${ID}`,
    );
  });

  it('uses the scheme of the app while there is no web address', () => {
    for (const host of [undefined, null, '']) {
      expect(appLink({ to: 'claim', token }, host)).toBe(
        `sportspark://link?to=claim&token=${token}`,
      );
    }
  });
});
