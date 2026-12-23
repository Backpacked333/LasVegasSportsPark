import { describe, expect, it } from 'vitest';
import { maskPath } from './request-log.middleware';

const TOKEN = 'Zk3-9aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789_-x';
const ID = '01a1c000-0000-7000-8000-0000000000c1';

describe('§4.14 the access log holds nothing that opens a record', () => {
  it('a calendar-feed token never reaches the log, whatever its length or suffix', () => {
    for (const token of [TOKEN, `${TOKEN}.ics`, 'short', ID]) {
      expect(maskPath(`/v1/calendar-feeds/${token}`)).toBe('/v1/calendar-feeds/:secret');
    }
  });

  it('the token of the deprecated claim route is masked, the route that carries it in the body is not', () => {
    expect(maskPath(`/v1/claims/${TOKEN}/accept`)).toBe('/v1/claims/:secret/accept');
    expect(maskPath('/v1/claims/sixteencharacter/accept')).toBe('/v1/claims/:secret/accept');
    expect(maskPath('/v1/claims/accept')).toBe('/v1/claims/accept');
  });

  it('identifiers read :id, also with a file suffix, and any other long token is masked', () => {
    expect(maskPath(`/v1/people/${ID}/grants/${ID.toUpperCase()}`)).toBe(
      '/v1/people/:id/grants/:id',
    );
    expect(maskPath(`/v1/money-documents/${ID}.pdf`)).toBe('/v1/money-documents/:id.pdf');
    expect(maskPath(`/v1/anything/${TOKEN}`)).toBe('/v1/anything/:secret');
  });

  it('a short public code and an ordinary route stay readable', () => {
    expect(maskPath('/v1/public/tournaments/SPRING-26/standings')).toBe(
      '/v1/public/tournaments/SPRING-26/standings',
    );
    expect(maskPath('/v1/ready')).toBe('/v1/ready');
  });

  it('the query string is dropped', () => {
    expect(maskPath(`/v1/people?search=Rivera&key=${TOKEN}`)).toBe('/v1/people');
  });
});
