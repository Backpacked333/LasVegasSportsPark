/**
 * What a rendered screen asked the API for: every path in order, with record ids as `{id}`, whether
 * or not the test had an answer for it. (`FakeRequest.route` names one request by the API's own
 * template, `answered` says whether the test answered it.)
 */
import type { FakeFetch } from '@sportspark/api-client/testing';

const RECORD_ID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

export function askedFor(fake: Pick<FakeFetch, 'requests'>): string[] {
  return fake.requests.map((r) => r.path.replace(RECORD_ID, '{id}'));
}
