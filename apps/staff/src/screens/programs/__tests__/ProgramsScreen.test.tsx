/**
 * SCR-S-14 programs (SPK-CAT-001, SPK-YOUTH-001, SPK-UX-008): list, create with an idempotency
 * key, keep input on a validation failure, permission restriction shown as not available, keyset
 * paging with "Load more" (§4.5).
 */
import { fakeResponse } from '@sportspark/api-client/testing';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { askedFor } from '../../../testing/asked';
import { createTestApp, MENU_READS, mePermissions } from '../../../testing/test-app';
import {
  OFFERING_B_ID,
  OFFERING_ID,
  PROGRAM_ID,
  apiError,
  capacityPool,
  offering,
  ok,
  program,
} from '../../../features/registration-finance/__tests__/fixtures';
import { findErrorCode } from '../../../testing/error-code';

const LIST = ok({
  items: [
    program(),
    program({ id: `${PROGRAM_ID.slice(0, -1)}2`, name: 'Winter camp', status: 'draft' }),
  ],
  nextCursor: null,
});

describe('SCR-S-14 ProgramsScreen', () => {
  it('SPK-CAT-001: lists reusable programs with their status as text and a link to each', async () => {
    const app = createTestApp({ routes: { 'GET /programs': LIST } });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByRole('link', { name: 'Spring academy' })).toHaveAttribute(
      'href',
      `/programs/${PROGRAM_ID}`,
    );
    expect(within(items[0]!).getByText('active')).toBeInTheDocument();
    expect(within(items[0]!).getByText(/Ages 8 to 10/)).toBeInTheDocument();
    expect(within(items[1]!).getByText('draft')).toBeInTheDocument();
  });

  it('SPK-REG-008: a program card shows committed and held places of its offerings, and the readiness rail per offering', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'GET /offerings': ok({
          items: [
            offering({ publicationState: 'registration_open' }),
            offering({ id: OFFERING_B_ID, name: 'Spring academy U12', startsOn: '2026-12-01' }),
          ],
          nextCursor: null,
        }),
        'GET /capacity-pools': ok([
          capacityPool({ participantsPerStaff: 10, staffCount: 1 }),
          capacityPool({
            id: `${PROGRAM_ID.slice(0, -1)}9`,
            offeringId: OFFERING_B_ID,
            scopeId: OFFERING_B_ID,
            committed: 5,
            held: 0,
          }),
        ]),
      },
    });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    const card = within(list).getAllByRole('listitem')[0]!;
    // Both offerings' pools, summed: 24 committed and 1 held of 40, written out (SPK-UX-009).
    expect(await within(card).findByText('24 / 40 · 1 held')).toBeInTheDocument();
    expect(within(card).getByText('15 places left')).toBeInTheDocument();
    expect(within(card).getByText(/1 open/)).toBeInTheDocument();
    const rail = screen.getByRole('region', { name: 'Readiness: Spring academy' });
    const byOffering = within(rail).getByRole('list', { name: 'Enrollment by offering' });
    expect(within(byOffering).getByText('19 / 20 · 1 held')).toBeInTheDocument();
    expect(within(byOffering).getByText('Full')).toBeInTheDocument();
    const checks = within(rail).getByRole('list', { name: 'Readiness checks' });
    expect(within(checks).getByText('1 of 2')).toBeInTheDocument();
    expect(within(checks).getByText('Staff planned (1:10 ratio)')).toBeInTheDocument();
    expect(within(checks).getByText('1 / 2')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Readiness: Winter camp' }));
    expect(screen.getByRole('region', { name: 'Readiness: Winter camp' })).toBeInTheDocument();
    expect(app.fake.requests.find((r) => r.route === '/offerings')?.query.view).toBe('staff');
  });

  const RATIO = {
    capacityUnits: [
      { unit: 'seats' as const, limit: 12, staffingRatio: { participantsPerStaff: 6 } },
    ],
  };

  it('SPK-REG-008, SPK-YOUTH-002: before the first registration the places and the staff ratio set on the offering are shown, not "no pool"', async () => {
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'GET /offerings': ok({
          items: [
            offering(
              { publicationState: 'registration_open', capacity: [{ unit: 'seats', limit: 12 }] },
              RATIO,
            ),
          ],
          nextCursor: null,
        }),
        'GET /capacity-pools': ok([]),
      },
    });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    const card = within(list).getAllByRole('listitem')[0]!;
    expect(await within(card).findByText('0 / 12')).toBeInTheDocument();
    expect(within(card).getByText('12 places left')).toBeInTheDocument();
    const rail = screen.getByRole('region', { name: 'Readiness: Spring academy' });
    const checks = within(rail).getByRole('list', { name: 'Readiness checks' });
    expect(within(checks).getByText('Staff planned (1:6 ratio)')).toBeInTheDocument();
    expect(within(checks).getByText('2 / 2')).toBeInTheDocument();
    expect(screen.queryByText(/pool/i)).toBeNull();
  });

  it('SPK-REG-008, SPK-YOUTH-002: 12 places with a staffing ratio are 12 places, not 24: the staffing pool is not a second set of places', async () => {
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'GET /offerings': ok({
          items: [offering({ publicationState: 'registration_open' }, RATIO)],
          nextCursor: null,
        }),
        'GET /capacity-pools': ok([
          capacityPool({ capacity: 12, committed: 2, held: 1, available: 9 }),
          capacityPool({
            id: `${PROGRAM_ID.slice(0, -1)}9`,
            constraintKind: 'staffing',
            capacity: 12,
            committed: 2,
            held: 1,
            available: 9,
            participantsPerStaff: 6,
            staffCount: 2,
          }),
        ]),
      },
    });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    const card = within(list).getAllByRole('listitem')[0]!;
    expect(await within(card).findByText('2 / 12 · 1 held')).toBeInTheDocument();
    expect(within(card).getByText('9 places left')).toBeInTheDocument();
    expect(screen.getByText(/2 places committed/)).toBeInTheDocument();
  });

  it('SPK-CAT-001, SPK-UX-010: a role that is listed published offerings only is not told that a program has none; who makes them is', async () => {
    const open = (actions: string[]) =>
      createTestApp({
        routes: {
          'GET /me/permissions': mePermissions({ actions }),
          'GET /programs': LIST,
          'GET /offerings': ok({ items: [], nextCursor: null }),
          'GET /capacity-pools': ok([]),
        },
      }).at('/programs');
    const reads = [...MENU_READS, 'enrollment.read_capacity'];
    const reader = render(open(reads));
    const list = await screen.findByRole('list', { name: 'Programs' });
    const card = within(list).getAllByRole('listitem')[0]!;
    expect(
      await within(card).findByText('No published offerings. Open the program to see its drafts.'),
    ).toBeInTheDocument();
    expect(within(card).getByText('0 published offerings')).toBeInTheDocument();
    expect(screen.queryByText(/No dated offerings yet/)).toBeNull();
    reader.unmount();
    // Who makes offerings and who enters their prices are listed the drafts as well (SPK-PAY-002).
    for (const action of ['catalog.manage_offerings', 'catalog.manage_price_rules']) {
      const lists = render(open([...reads, action]));
      expect((await screen.findAllByText('No dated offerings yet.')).length).toBeGreaterThan(0);
      expect(screen.queryByText(/published offering/)).toBeNull();
      lists.unmount();
    }
  });

  it('SPK-CAT-001: places set on an offering are shown before the first one is taken, when no pool exists yet', async () => {
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'GET /offerings': ok({
          // The staff block names the same units as the public ones, as the service answers them.
          items: [
            offering(
              { capacity: [{ unit: 'team_entries', limit: 6 }] },
              { capacityUnits: [{ unit: 'team_entries', limit: 6 }] },
            ),
          ],
          nextCursor: null,
        }),
        'GET /capacity-pools': ok([]),
      },
    });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    const card = within(list).getAllByRole('listitem')[0]!;
    expect(await within(card).findByText('0 / 6')).toBeInTheDocument();
    const rail = screen.getByRole('region', { name: 'Readiness: Spring academy' });
    expect(within(rail).getByText('0 / 6')).toBeInTheDocument();
  });

  it('SPK-REG-008/SPK-CAT-001: the rail shows enrollment by age, form completion and the waitlist from the offering summaries', async () => {
    const summary = (offeringId: string, extra: Record<string, unknown> = {}) => ({
      offeringId,
      referenceDate: '2026-12-01',
      enrolled: { confirmed: 3, pending: 1 },
      byAge: [
        { ageYears: 8, confirmed: 1, pending: 1 },
        { ageYears: 10, confirmed: 1, pending: 0 },
        { ageYears: null, confirmed: 1, pending: 0 },
      ],
      forms: {
        requiredFormCount: 1,
        participantCount: 4,
        participantsComplete: 2,
        percentComplete: 50,
      },
      waitlist: { waiting: 2, offered: 1 },
      ...extra,
    });
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'GET /offerings': ok({
          items: [
            offering({
              publicationState: 'registration_open',
              requiredFormPolicyVersionIds: [`${PROGRAM_ID.slice(0, -1)}7`],
            }),
          ],
          nextCursor: null,
        }),
        'GET /capacity-pools': ok([capacityPool()]),
        'GET /offering-enrollment-summaries': ok({
          items: [summary(OFFERING_ID)],
          unavailableOfferingIds: [],
        }),
      },
    });
    render(app.at('/programs'));
    const rail = await screen.findByRole('region', { name: 'Readiness: Spring academy' });
    expect(
      await within(rail).findByText(/Age 8: 2, Age 10: 1, Age not recorded: 1/),
    ).toBeInTheDocument();
    const checks = within(rail).getByRole('list', { name: 'Readiness checks' });
    expect(within(checks).getByText('Forms complete')).toBeInTheDocument();
    expect(within(checks).getByText('2 of 4 participants')).toBeInTheDocument();
    expect(within(checks).getByText('2 waiting · 1 offer open')).toBeInTheDocument();
    expect(within(rail).getByText(/Ages are counted in whole years/)).toBeInTheDocument();
    const list = screen.getByRole('list', { name: 'Programs' });
    expect(within(list).getAllByText(/2 waiting · 1 offer open/).length).toBeGreaterThan(0);
    const request = app.fake.requests.find((r) => r.route === '/offering-enrollment-summaries');
    expect(request?.query.offeringIds).toBe(OFFERING_ID);
  });

  it('says enrollment summaries are not available when the API refuses them', async () => {
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'GET /offerings': ok({ items: [offering()], nextCursor: null }),
        'GET /capacity-pools': ok([capacityPool()]),
        'GET /offering-enrollment-summaries': apiError(403, 'ACCESS_DENIED'),
      },
    });
    render(app.at('/programs'));
    const rail = await screen.findByRole('region', { name: 'Readiness: Spring academy' });
    expect(
      await within(rail).findByText(
        'Enrollment by age, form completion and waitlist counts are not available to you.',
      ),
    ).toBeInTheDocument();
  });

  it('keeps the programs when capacity is not available, and says capacity is not shown', async () => {
    const app = createTestApp({ routes: { 'GET /programs': LIST } });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    expect(
      await within(list).findAllByText(/Capacity not shown: offerings or pools are not available/),
    ).toHaveLength(2);
  });

  it('SPK-UX-005: a role that reads programs without their enrollment is told nothing of capacity, and nothing refused is asked for', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({
          staffRoles: ['facilities_operator'],
          actions: ['catalog.read_catalog'],
        }),
        'GET /programs': LIST,
        'GET /offerings': ok({ items: [offering()], nextCursor: null }),
      },
    });
    render(app.at('/programs'));
    const rail = await screen.findByRole('region', { name: 'Readiness: Spring academy' });
    expect(within(rail).getByText('Prices set')).toBeInTheDocument();
    // "No pool" would be a guess: the pools were not read.
    expect(screen.queryByText(/capacity/i)).toBeNull();
    expect(within(rail).queryByText(/Staff ratio/)).toBeNull();
    expect(within(rail).queryByRole('link', { name: /^Waitlist of/ })).toBeNull();
    const asked = askedFor(app.fake);
    expect(asked).not.toContain('/capacity-pools');
    expect(asked).not.toContain('/offering-enrollment-summaries');
  });

  it('says so when there are no programs', async () => {
    const app = createTestApp({ routes: { 'GET /programs': ok({ items: [], nextCursor: null }) } });
    render(app.at('/programs'));
    expect(await screen.findByRole('heading', { name: 'No programs' })).toBeInTheDocument();
  });

  it('creates a program with an idempotency key and opens it', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'POST /programs': ok(program({ name: 'Futsal clinic', status: 'draft' }), 201),
        'GET /programs/{id}': ok(program({ name: 'Futsal clinic', status: 'draft' })),
        'GET /programs/{id}/offerings': ok({ items: [], nextCursor: null }),
      },
    });
    render(app.at('/programs'));
    await screen.findByRole('list', { name: 'Programs' });
    await user.type(screen.getByLabelText(/^Program name/), 'Futsal clinic');
    await user.type(screen.getByLabelText(/^Activity type/), 'futsal');
    await user.type(screen.getByLabelText('Minimum age (years)'), '9');
    await user.click(screen.getByRole('button', { name: 'Create program' }));
    expect(await screen.findByRole('heading', { name: 'Futsal clinic' })).toBeInTheDocument();
    const post = app.fake.requests.find((r) => r.method === 'POST' && r.route === '/programs');
    expect(post?.body).toEqual({
      name: 'Futsal clinic',
      activityType: 'futsal',
      ageBand: { minAgeYears: 9 },
      status: 'draft',
    });
    expect(post?.headers['idempotency-key']).toMatch(/^key-\d{8}$/);
  });

  it('checks required fields before sending and keeps the input after a VALIDATION_FAILED answer', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /programs': LIST,
        'POST /programs': apiError(400, 'VALIDATION_FAILED', {
          message: 'Request validation failed.',
          nextAction: 'correct_input',
          details: [{ path: 'activityType', message: 'Too long', code: 'too_big' }],
        }),
      },
    });
    render(app.at('/programs'));
    await screen.findByRole('list', { name: 'Programs' });
    await user.click(screen.getByRole('button', { name: 'Create program' }));
    expect(screen.getByText('Enter a name.')).toBeInTheDocument();
    expect(screen.getByLabelText(/^Program name/)).toHaveAttribute('aria-invalid', 'true');
    expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false);

    await user.type(screen.getByLabelText(/^Program name/), 'Futsal clinic');
    await user.type(screen.getByLabelText(/^Activity type/), 'futsal');
    await user.click(screen.getByRole('button', { name: 'Create program' }));
    expect(await findErrorCode(document.body, 'VALIDATION_FAILED')).toBeInTheDocument();
    expect(screen.getAllByText(/Too long/).length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/^Program name/)).toHaveValue('Futsal clinic');
  });

  it('shows a permission restriction as not available, naming the missing permission', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /programs': apiError(403, 'ACCESS_DENIED', {
          details: { action: 'catalog.list_programs' },
        }),
        'POST /programs': apiError(403, 'ACCESS_DENIED', {
          nextAction: 'contact_support_or_request_access',
          details: { action: 'catalog.manage_programs' },
        }),
      },
    });
    render(app.at('/programs'));
    expect(await screen.findByText('Not available')).toBeInTheDocument();
    await user.type(screen.getByLabelText(/^Program name/), 'Futsal clinic');
    await user.type(screen.getByLabelText(/^Activity type/), 'futsal');
    await user.click(screen.getByRole('button', { name: 'Create program' }));
    expect(await screen.findByText('Not available to you')).toBeInTheDocument();
    expect(screen.getByText(/permission to manage programs/)).toBeInTheDocument();
  });

  it('disables creation offline and keeps what was typed', async () => {
    const user = userEvent.setup();
    const app = createTestApp({ routes: { 'GET /programs': LIST }, online: false });
    render(app.at('/programs'));
    await user.type(await screen.findByLabelText(/^Program name/), 'Futsal clinic');
    expect(screen.getByRole('button', { name: 'Create program' })).toBeDisabled();
    expect(screen.getByText(/creating a program needs a connection/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Program name/)).toHaveValue('Futsal clinic');
    await waitFor(() => expect(app.fake.requests.some((r) => r.method === 'POST')).toBe(false));
  });

  it('§4.5: pages programs with the API cursor and never hides that more exist', async () => {
    const user = userEvent.setup();
    const app = createTestApp({
      routes: {
        'GET /programs': (request) =>
          fakeResponse(
            200,
            request.query.cursor === 'p2'
              ? {
                  items: [program({ id: `${PROGRAM_ID.slice(0, -1)}3`, name: 'Summer camp' })],
                  nextCursor: null,
                }
              : { items: [program()], nextCursor: 'p2' },
          ),
      },
    });
    render(app.at('/programs'));
    const list = await screen.findByRole('list', { name: 'Programs' });
    await user.click(screen.getByRole('button', { name: 'Load more programs' }));
    expect(await within(list).findByRole('link', { name: 'Summer camp' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load more programs' })).toBeNull();
    expect(
      app.fake.requests.filter((r) => r.route === '/programs').map((r) => r.query.cursor ?? null),
    ).toEqual([null, 'p2']);
  });
});
