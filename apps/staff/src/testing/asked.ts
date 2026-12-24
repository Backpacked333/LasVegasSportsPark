/**
 * What a rendered screen asked the API for: every path in order, with record ids as `{id}`. A
 * request the test has no answer for is named too. `FakeRequest.route` is null for one of those, so
 * "this route is not among the requests" would hold even when the screen did ask.
 */
import type { FakeFetch } from '@sportspark/api-client/testing';

const RECORD_ID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;

export function askedFor(fake: Pick<FakeFetch, 'requests'>): string[] {
  return fake.requests.map((r) => r.path.replace(RECORD_ID, '{id}'));
}
