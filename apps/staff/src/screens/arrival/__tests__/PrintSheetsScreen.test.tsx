/**
 * Today's lists for paper (§4.15, §4.14, SPK-ENTRY-001): one sheet per session with every expected
 * person, whom to phone and boxes for the times; never a birth date or a care note's text; hidden
 * from a role without the read; and a print stylesheet that leaves the shell out.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADULT,
  CHILD_1,
  CHILD_2,
  OFFERING,
  SESSION_1,
  SESSION_2,
  oneFacilityMe,
} from '../../../features/operations/testing';
import { FACILITY_A, MENU_READS, createTestApp, mePermissions } from '../../../testing/test-app';

const session = (sessionId: string, title: string, start: string, end: string) => ({
  sessionId,
  offeringId: OFFERING,
  offeringName: 'Junior skills',
  sequence: 1,
  title,
  scheduledStart: start,
  scheduledEnd: end,
  status: 'scheduled',
  facilityId: FACILITY_A,
  timezone: 'America/Los_Angeles',
  location: { source: 'session', label: 'Court 2', resources: [] },
});
const MORNING = session(
  SESSION_1,
  'Morning',
  '2026-10-24T16:00:00.000Z',
  '2026-10-24T17:00:00.000Z',
);
/** Over before the test's clock (5 AM at the facility). */
const OVER = session(SESSION_2, 'Early', '2026-10-24T10:00:00.000Z', '2026-10-24T11:00:00.000Z');

const sheet = (overrides: Record<string, unknown> = {}) => ({
  sessionId: SESSION_1,
  readAt: '2026-10-24T12:00:00.000Z',
  people: [
    {
      personId: CHILD_1,
      displayName: 'Alex Example',
      kind: 'child',
      hasCareNote: true,
      phones: [
        { name: 'Lena Example', phone: '+1 555 0100', relation: 'guardian' },
        { name: 'Ira Example (Uncle)', phone: '+1 555 0101', relation: 'emergency_contact' },
      ],
    },
    {
      personId: CHILD_2,
      displayName: 'Blake Example',
      kind: 'child',
      hasCareNote: false,
      phones: [],
    },
    {
      personId: ADULT,
      displayName: 'Sam Example',
      kind: 'adult',
      hasCareNote: false,
      phones: [{ name: 'Sam Example', phone: '+1 555 0102', relation: 'participant' }],
    },
  ],
  ...overrides,
});

function routes(extra: Record<string, FakeHandler> = {}): Record<string, FakeHandler> {
  return {
    'GET /me': oneFacilityMe(),
    'GET /sessions': { status: 200, body: { items: [MORNING, OVER], nextCursor: null } },
    'GET /events': { status: 200, body: { items: [], nextCursor: null } },
    'GET /attendance/day-sheet': { status: 200, body: sheet() },
    ...extra,
  };
}

describe("today's lists for paper (§4.15)", () => {
  afterEach(() => vi.unstubAllGlobals());

  it('§4.15: one sheet per session still to run, with every expected person, whom to phone and boxes to fill in', async () => {
    const print = vi.fn();
    vi.stubGlobal('print', print);
    const user = userEvent.setup();
    const app = createTestApp({ routes: routes() });
    render(app.at('/arrival/print'));
    const page = await screen.findByRole('region', { name: 'Sheet: Junior skills: Morning' });
    const table = within(page).getByRole('table', { name: 'Expected in Junior skills: Morning' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Name', 'Care note', 'Phone', 'In', 'Out']);
    const alex = within(table).getByRole('row', { name: /Alex Example/ });
    expect(alex).toHaveTextContent('Yes, ask the desk');
    expect(alex).toHaveTextContent('+1 555 0100 Lena Example');
    expect(alex).toHaveTextContent('+1 555 0101 Ira Example (Uncle)');
    expect(within(table).getByRole('row', { name: /Blake Example/ })).toHaveTextContent(
      'No number on file',
    );
    expect(within(table).getByRole('row', { name: /Sam Example \(adult\)/ })).toHaveTextContent(
      '+1 555 0102',
    );
    expect(page).toHaveTextContent('Court 2');
    expect(page).toHaveTextContent('Printed Sat, Oct 24, 5:00 AM PDT');
    expect(page).toHaveTextContent('Destroy it at the end of the day.');
    // The session that is over is offered, not chosen, and its list was not read.
    expect(screen.getByRole('checkbox', { name: /Early/ })).not.toBeChecked();
    expect(app.fake.requests.filter((r) => r.route === '/attendance/day-sheet')).toHaveLength(1);
    await user.click(await screen.findByRole('button', { name: 'Print 1 sheet' }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it('SPK-ENTRY-001 / §4.14: a league game has a sheet with a table per team, whose form is missing and who may not play, without a reason', async () => {
    const GAME = '019f5a10-0000-7000-8000-0000000000e1';
    const player = (teamName: string, more: Record<string, unknown> = {}) => ({
      teamName,
      jerseyNumber: null,
      formsMissing: false,
      mayPlay: true,
      ...more,
    });
    const [alex, blake, sam] = sheet().people;
    const app = createTestApp({
      routes: routes({
        'GET /sessions': { status: 200, body: { items: [], nextCursor: null } },
        'GET /events': {
          status: 200,
          body: {
            items: [
              {
                id: GAME,
                kind: 'game',
                title: 'Desert Foxes v Palo Verde',
                status: 'published',
                sourceType: 'fixture',
                sourceId: 'f',
                facilityId: FACILITY_A,
                timezone: 'America/Los_Angeles',
                scheduledStart: '2026-10-25T02:00:00.000Z',
                scheduledEnd: '2026-10-25T02:40:00.000Z',
                resourceIds: ['res-2'],
                commitments: [],
              },
            ],
            nextCursor: null,
          },
        },
        'GET /resources': { status: 200, body: [{ id: 'res-2', name: 'Field 2' }] },
        'GET /attendance/day-sheet': {
          status: 200,
          body: sheet({
            sessionId: null,
            eventId: GAME,
            people: [
              { ...blake, player: player('Palo Verde') },
              { ...alex, player: player('Desert Foxes', { jerseyNumber: 7, formsMissing: true }) },
              { ...sam, player: player('Desert Foxes', { mayPlay: false }) },
            ],
          }),
        },
      }),
    });
    render(app.at('/arrival/print'));
    expect(await screen.findByText('Only the games below can be printed.')).toBeInTheDocument();
    const page = await screen.findByRole('region', { name: 'Sheet: Desert Foxes v Palo Verde' });
    expect(page).toHaveTextContent('Field 2');
    expect(
      within(page)
        .getAllByRole('heading', { level: 4 })
        .map((h) => h.textContent),
    ).toEqual(['Desert Foxes', 'Palo Verde']);
    const foxes = within(page).getByRole('table', { name: 'Expected for Desert Foxes' });
    expect(
      within(foxes)
        .getAllByRole('columnheader')
        .map((h) => h.textContent),
    ).toEqual(['Name', 'To settle first', 'Care note', 'Phone', 'In', 'Out']);
    expect(within(foxes).getByRole('row', { name: /Alex Example \(no\. 7\)/ })).toHaveTextContent(
      'Form missing',
    );
    expect(within(foxes).getByRole('row', { name: /Sam Example/ })).toHaveTextContent(
      'May not play: ask the league office',
    );
    const verde = within(page).getByRole('table', { name: 'Expected for Palo Verde' });
    expect(within(verde).getByRole('row', { name: /Blake Example/ })).not.toHaveTextContent(
      /missing|May not play/,
    );
    expect(
      app.fake.requests.filter((r) => r.route === '/attendance/day-sheet').map((r) => r.query),
    ).toEqual([{ eventId: GAME }]);
    expect(await screen.findByRole('button', { name: 'Print 1 sheet' })).toBeEnabled();
  });

  it('DEC-075: "Collected by" is on the sheet only while the organization checks pickup', async () => {
    const app = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({ enabled: ['supervised_pickup'] }),
      }),
    });
    render(app.at('/arrival/print'));
    expect(
      await screen.findByRole('columnheader', { name: 'Collected by (name and signature)' }),
    ).toBeInTheDocument();
  });

  it('§4.14: a role that may not read care notes gets no care column', async () => {
    const people = sheet().people.map((p) => ({ ...p, hasCareNote: null }));
    const app = createTestApp({
      routes: routes({ 'GET /attendance/day-sheet': { status: 200, body: sheet({ people }) } }),
    });
    render(app.at('/arrival/print'));
    await screen.findByRole('columnheader', { name: 'Phone' });
    expect(screen.queryByRole('columnheader', { name: 'Care note' })).toBeNull();
  });

  it('SPK-UX-008: a list that could not be read is said so, and nothing is printed as if it were whole', async () => {
    let fail = true;
    const user = userEvent.setup();
    const app = createTestApp({
      routes: routes({
        'GET /attendance/day-sheet': () =>
          fail
            ? fakeResponse(503, apiErrorBody('INTERNAL_ERROR', { message: 'Not now.' }))
            : fakeResponse(200, sheet()),
      }),
    });
    render(app.at('/arrival/print'));
    expect(await screen.findByText(/One sheet could not load/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print 1 sheet' })).toBeDisabled();
    fail = false;
    await user.click(screen.getByRole('button', { name: /Try again|Retry/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Print 1 sheet' })).toBeEnabled(),
    );
  });

  it('SPK-UX-005: Session attendance links to it, and a role without the read gets neither the link nor the page', async () => {
    const allowed = createTestApp({ routes: routes() });
    const { unmount } = render(allowed.at('/arrival/attendance'));
    expect(await screen.findByRole('link', { name: /Print today.s sheets/ })).toHaveAttribute(
      'href',
      '/arrival/print',
    );
    unmount();
    const refused = createTestApp({
      routes: routes({
        'GET /me/permissions': mePermissions({
          actions: MENU_READS.filter((id) => id !== 'entry.read_day_sheet'),
        }),
      }),
    });
    render(refused.at('/arrival/attendance'));
    await screen.findByRole('heading', { name: 'Session attendance' });
    await waitFor(() =>
      expect(screen.queryByRole('link', { name: /Print today.s sheets/ })).toBeNull(),
    );
  });

  it('the print stylesheet leaves the shell, the tabs and the buttons off the paper', () => {
    const css = readFileSync(resolve(__dirname, '../../../ui/paper.css'), 'utf8');
    const print = css.slice(css.indexOf('@media print'));
    const hidden = print.slice(0, print.indexOf('display: none !important'));
    for (const part of ['.shell-side', '.shell-header', '.ops-tabs', '.no-print', '.button']) {
      expect(hidden).toContain(part);
    }
  });
});
