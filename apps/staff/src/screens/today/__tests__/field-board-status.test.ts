/**
 * Management walkthrough issue 6: the field board's status for a free pitch agrees with the
 * session drawer's "Field" check (SPK-READY-001): "Ready" only once the crew marked the pitch
 * ready; a half pitch follows its whole pitch; rooms carry no field check.
 */
import { describe, expect, it } from 'vitest';
import { rowStatus } from '../FieldBoard';
import type { FieldPreparationDay } from '../field-readiness';
import type { ResourceStatus } from '../today-model';

const PITCH = '0192f1a0-0000-7000-8000-0000000000b1';
const HALF = '0192f1a0-0000-7000-8000-0000000000b2';
const ROOM = '0192f1a0-0000-7000-8000-0000000000b3';

function resource(
  resourceId: string,
  kind: ResourceStatus['kind'],
  parentResourceId: string | null = null,
): ResourceStatus {
  return {
    resourceId,
    name: resourceId === ROOM ? 'Party room' : 'Field 1',
    kind,
    parentResourceId,
    status: 'open',
    restrictions: [],
  } as unknown as ResourceStatus;
}

const resources = [
  resource(PITCH, 'pitch'),
  resource(HALF, 'subdivision', PITCH),
  resource(ROOM, 'room'),
];
const free = { current: null, next: null } as unknown as Parameters<typeof rowStatus>[1];

function day(items: FieldPreparationDay['items']): FieldPreparationDay {
  return {
    facilityId: '0192f1a0-0000-7000-8000-00000000fa01',
    date: '2026-10-24',
    timezone: 'America/Los_Angeles',
    checklist: ['lines', 'goals_anchored', 'nets', 'corner_flags'],
    items,
  };
}

const prep = (status: 'in_progress' | 'ready', checkedItems: FieldPreparationDay['checklist']) =>
  ({ resourceId: PITCH, status, checkedItems }) as unknown as FieldPreparationDay['items'][number];

describe('field board status (walkthrough issue 6)', () => {
  it('SPK-READY-001: a free pitch nobody prepared reads "Not ready · 0 of 4 checks", as the drawer does', () => {
    const field = { resources, preparations: day([]) };
    expect(rowStatus(resources[0]!, free, new Set(), field)).toEqual({
      tone: 'warning',
      label: 'Not ready · 0 of 4 checks',
    });
    // A half pitch shares its whole pitch's preparation.
    expect(rowStatus(resources[1]!, free, new Set(), field).label).toBe(
      'Not ready · 0 of 4 checks',
    );
    // A room carries no field check.
    expect(rowStatus(resources[2]!, free, new Set(), field)).toEqual({
      tone: 'success',
      label: 'Ready',
    });
  });

  it('SPK-READY-001: "Ready" once the crew marked the pitch ready; unknown preparations keep the old word', () => {
    expect(
      rowStatus(resources[0]!, free, new Set(), {
        resources,
        preparations: day([prep('in_progress', ['lines', 'nets'])]),
      }).label,
    ).toBe('Not ready · 2 of 4 checks');
    expect(
      rowStatus(resources[0]!, free, new Set(), {
        resources,
        preparations: day([prep('ready', ['lines', 'goals_anchored', 'nets', 'corner_flags'])]),
      }),
    ).toEqual({ tone: 'success', label: 'Ready' });
    expect(
      rowStatus(resources[0]!, free, new Set(), { resources, preparations: undefined }).label,
    ).toBe('Ready');
  });
});
