/**
 * SPK-ENTRY-005, §4.7 invariant 9: an attendance mark the coach saw is not lost when the tab closes
 * while its Undo is still offered. Only a browser shows whether a request outlives its page, so
 * the page is served here together with a small stand-in for the API that writes down what arrives.
 */
import { createServer, request as forward, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { SESSION_STORAGE_KEY } from '../src/session/browser-session-store';
import { fakePermissions } from '@sportspark/api-client/testing';

const ID = (n: number) => `0192f1a0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
const [FACILITY, OFFERING, SESSION, COACH, CHILD] = [ID(1), ID(2), ID(3), ID(4), ID(5)];

interface Received {
  body: unknown;
  key: string | undefined;
}

let server: Server;
let origin: string;
let received: Received[];

/** What the coach's screen reads: one class that started 12 minutes ago, with one child. */
function answers(): Record<string, unknown> {
  const start = new Date(Date.now() - 12 * 60_000).toISOString();
  const end = new Date(Date.now() + 33 * 60_000).toISOString();
  const title = 'Morning Class (session 1)';
  return {
    '/me': {
      principal: {
        kind: 'staff',
        organizationId: ID(9),
        accountId: ID(8),
        personId: COACH,
        staffRoles: ['coach'],
        facilityIds: [FACILITY],
      },
      person: null,
      staffMemberships: [],
      authorities: [],
    },
    '/me/permissions': fakePermissions({ staffRoles: ['coach'], areas: [], actions: [] }),
    '/me/inbox/unread-count': { unread: 0, capped: false, cap: 99 },
    '/facilities': {
      items: [
        {
          id: FACILITY,
          slug: 'park',
          name: 'Park',
          timezone: 'America/Los_Angeles',
          status: 'active',
          address: null,
          inStaffScope: true,
        },
      ],
    },
    '/me/assignments': {
      evaluatedAt: new Date().toISOString(),
      items: [
        {
          assignment: {
            id: ID(6),
            facilityId: FACILITY,
            personId: COACH,
            kind: 'coach',
            targetType: 'session',
            targetId: SESSION,
            offeringId: OFFERING,
            schedulingEventId: null,
            targetTitle: title,
            role: 'coach',
            slot: 1,
            engagement: 'regular',
            status: 'accepted',
            scheduledStart: start,
            scheduledEnd: end,
            turnaroundMinutes: 0,
            committedUntil: end,
            revision: 1,
            createdAt: start,
            updatedAt: start,
          },
          activity: {
            targetType: 'session',
            targetId: SESSION,
            title,
            facilityId: FACILITY,
            facility: { id: FACILITY, name: 'Park', timezone: 'America/Los_Angeles' },
            scheduledStart: start,
            scheduledEnd: end,
            participants: [],
          },
          fee: null,
          availableActions: [],
        },
      ],
    },
    '/attendance': {
      activity: {
        type: 'session',
        id: SESSION,
        offeringId: OFFERING,
        sessionId: SESSION,
        eventId: null,
      },
      people: [
        {
          personId: CHILD,
          givenName: 'Robin',
          familyName: 'Sample',
          displayName: 'Robin Sample',
          status: 'recorded',
          effectiveState: null,
          currentObservationIds: [],
          history: [],
        },
      ],
      notComing: null,
      expected: null,
    },
  };
}

/** The API's stand-in; everything that is not an API call comes from the web server under test. */
function standIn(web: URL): Server {
  return createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0] ?? '';
    if (!path.startsWith('/v1/')) {
      const proxied = forward(
        {
          host: web.hostname,
          port: web.port,
          path: req.url,
          method: req.method,
          headers: req.headers,
        },
        (from) => {
          res.writeHead(from.statusCode ?? 502, from.headers);
          from.pipe(res);
        },
      );
      proxied.on('error', () => res.writeHead(502).end());
      req.pipe(proxied);
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const json = (status: number, body: unknown) =>
        res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      if (req.method === 'POST') {
        received.push({
          body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null') as unknown,
          key: req.headers['idempotency-key'] as string | undefined,
        });
        json(201, { observation: { id: ID(7) }, duplicate: false, conflict: null });
        return;
      }
      const body = answers()[path.slice('/v1'.length)];
      json(body === undefined ? 404 : 200, body ?? { code: 'NOT_FOUND', message: 'Not found.' });
    });
  });
}

test.beforeEach(async ({ context, baseURL }) => {
  received = [];
  server = standIn(new URL(baseURL ?? 'http://localhost:5190'));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await context.addInitScript(
    ([key, session]) => window.sessionStorage.setItem(key as string, session as string),
    [SESSION_STORAGE_KEY, JSON.stringify({ token: 'made-up', expiresAt: null, accountId: ID(8) })],
  );
});
test.afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const child = (page: Page) => page.getByRole('button', { name: /^Robin Sample/ });

async function markHere(page: Page): Promise<void> {
  await page.goto(`${origin}/workspace`);
  await child(page).click();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeVisible();
  // The mark waits for its Undo: nothing has been sent.
  expect(received).toEqual([]);
}

test('SPK-ENTRY-005: a mark made just before the tab closes still reaches the service, once', async ({
  page,
}) => {
  await markHere(page);
  await page.close();
  await expect.poll(() => received.length).toBe(1);
  expect(received[0]?.body).toMatchObject({ personId: CHILD, observedState: 'present' });
  expect(received[0]?.key).toMatch(/.{8,}/);
});

test('SPK-ENTRY-005: a mark made just before the page is left for another one still reaches the service', async ({
  page,
}) => {
  await markHere(page);
  await page.goto('about:blank');
  await expect.poll(() => received.length).toBe(1);
});

test('SPK-ENTRY-005: Undo still takes a mark back before it is sent', async ({ page }) => {
  await markHere(page);
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.close();
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(received).toEqual([]);
});
