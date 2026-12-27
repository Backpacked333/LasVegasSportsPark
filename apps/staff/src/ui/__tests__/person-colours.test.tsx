/**
 * The colour a family chose, on every avatar of the dashboard (SPK-IAM-008 **Proposed**, PA-21,
 * capability `person_colours`), and which care notes flag at the desk (SPK-IAM-009 **Proposed**,
 * PA-21, capability `care_note_flags`).
 */
import { fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { PersonCareNotes } from '../../screens/arrival/CareNotesFlag';
import { createTestApp, mePermissions } from '../../testing/test-app';
import { Avatar, personColour } from '../Avatar';
import { createPersonColourStore, indexOfColour, usePersonColoursFrom } from '../person-colours';

const MAYA = '0192f1a0-0000-7000-8000-0000000000b1';
const LEO = '0192f1a0-0000-7000-8000-0000000000b2';

function names(colours: Record<string, string | null>): FakeHandler {
  return (req) => {
    const ids = req.queryAll?.ids ?? (req.query.ids ?? '').split(',');
    return fakeResponse(200, {
      items: ids
        .filter((id) => id in colours)
        .map((id) => ({
          personId: id,
          canonicalPersonId: id,
          givenName: 'Maya',
          familyName: 'Ortiz',
          displayName: 'Maya Ortiz',
          kind: 'child',
          colour: colours[id],
        })),
    });
  };
}

describe('SPK-IAM-008 (Proposed): the family’s colour on staff avatars', () => {
  it('the store reads the ids asked for together, once, and keeps what another read handed over', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async (ids: readonly string[]) => {
        void ids;
        return new Map([[MAYA, 'teal' as const]]);
      });
      const store = createPersonColourStore(read);
      const changed = vi.fn();
      store.subscribe(changed);
      store.put(LEO, 'purple');
      store.want(MAYA);
      store.want(MAYA);
      store.want(LEO);
      store.want('Maya Ortiz'); // a name is not an id: never sent
      expect(store.get(MAYA)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(25);
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith([MAYA]);
      expect(store.get(MAYA)).toBe('teal');
      expect(store.get(LEO)).toBe('purple');
      expect(changed).toHaveBeenCalled();
      // Known now: nothing more is read.
      store.want(MAYA);
      await vi.advanceTimersByTimeAsync(25);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed read leaves the derived colour and is not asked again', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async () => {
        throw new Error('offline');
      });
      const store = createPersonColourStore(read);
      store.want(MAYA);
      await vi.advanceTimersByTimeAsync(25);
      expect(store.get(MAYA)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('with person colours on, an avatar takes the chosen colour from the names read', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ enabled: ['person_colours'] }),
        'GET /person-names': names({ [MAYA]: 'teal', [LEO]: null }),
      },
    });
    render(
      <>
        <Avatar name="Maya Ortiz" personKey={MAYA} />
        <Avatar name="Leo Ortiz" personKey={LEO} />
      </>,
      { wrapper: app.wrapper },
    );
    const maya = screen.getByRole('img', { name: 'Maya Ortiz' });
    await waitFor(() =>
      expect(maya.getAttribute('data-colour')).toBe(String(indexOfColour('teal'))),
    );
    // No colour chosen: the derived one stays.
    expect(screen.getByRole('img', { name: 'Leo Ortiz' }).getAttribute('data-colour')).toBe(
      String(personColour(LEO)),
    );
    const reads = app.fake.requests.filter((r) => r.route === '/person-names');
    expect(reads).toHaveLength(1);
  });

  it('with person colours off, nothing is read and the derived colour stands', async () => {
    const app = createTestApp();
    render(<Avatar name="Maya Ortiz" personKey={MAYA} />, { wrapper: app.wrapper });
    await waitFor(() =>
      expect(app.fake.requests.some((r) => r.route === '/me/permissions')).toBe(true),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(app.fake.requests.some((r) => r.route === '/person-names')).toBe(false);
    expect(screen.getByRole('img', { name: 'Maya Ortiz' }).getAttribute('data-colour')).toBe(
      String(personColour(MAYA)),
    );
  });

  it('a colour that came with another read (the attendance list) is used without the names read', async () => {
    const app = createTestApp({
      routes: { 'GET /me/permissions': mePermissions({ enabled: ['person_colours'] }) },
    });
    function Roster() {
      usePersonColoursFrom(PEOPLE);
      return <Avatar name="Maya Ortiz" personKey={MAYA} />;
    }
    const PEOPLE = [{ personId: MAYA, colour: 'orange' as const }];
    render(<Roster />, { wrapper: app.wrapper });
    await waitFor(() =>
      expect(screen.getByRole('img', { name: 'Maya Ortiz' }).getAttribute('data-colour')).toBe(
        String(indexOfColour('orange')),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(app.fake.requests.some((r) => r.route === '/person-names')).toBe(false);
  });

  it('outside the providers (a component on its own) the avatar keeps the derived colour', () => {
    render(<Avatar name="Maya Ortiz" personKey={MAYA} />);
    expect(screen.getByRole('img', { name: 'Maya Ortiz' }).getAttribute('data-colour')).toBe(
      String(personColour(MAYA)),
    );
  });
});

describe('SPK-IAM-009 (Proposed): only flagged care notes show as flags for a looked-up person', () => {
  const note = (id: string, kind: string, body: string, flagAtCheckIn: boolean) => ({
    id,
    personId: MAYA,
    kind,
    body,
    status: 'active',
    recordedAt: '2026-10-20T10:00:00.000Z',
    retiredAt: null,
    revision: 1,
    flagAtCheckIn,
  });
  const notes = {
    status: 200,
    body: {
      personId: MAYA,
      notes: [
        note('0192f1a0-0000-7000-8000-00000000c101', 'allergy', 'Peanuts · severe', true),
        note('0192f1a0-0000-7000-8000-00000000c102', 'care_instruction', 'Asthma when hot', false),
      ],
      visibleToRoles: ['front_desk'],
      readAudited: true,
    },
  };

  it('with care note flags on, the unflagged note is counted, not shown', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({
          enabled: ['care_note_flags'],
          actions: ['identity.read_care_notes'],
        }),
        'GET /people/{id}/care-notes': notes,
      },
    });
    render(<PersonCareNotes personId={MAYA} name="Maya Ortiz" />, { wrapper: app.wrapper });
    expect(await screen.findByText('Peanuts · severe')).toBeInTheDocument();
    expect(screen.queryByText('Asthma when hot')).toBeNull();
    expect(
      screen.getByText('1 more note is not flagged for check-in. It is in the person’s record.'),
    ).toBeInTheDocument();
  });

  it('with care note flags off, every note flags, as before', async () => {
    const app = createTestApp({
      routes: {
        'GET /me/permissions': mePermissions({ actions: ['identity.read_care_notes'] }),
        'GET /people/{id}/care-notes': notes,
      },
    });
    render(<PersonCareNotes personId={MAYA} name="Maya Ortiz" />, { wrapper: app.wrapper });
    expect(await screen.findByText('Peanuts · severe')).toBeInTheDocument();
    expect(screen.getByText('Asthma when hot')).toBeInTheDocument();
  });
});
