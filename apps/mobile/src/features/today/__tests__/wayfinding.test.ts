/**
 * Gates and walk times as the parent app reads them (`GET /v1/facilities/{id}/wayfinding`; handoff
 * M 1b "North Complex · Gate B" and Directions, M 1h "a 4 min walk"). Recorded facts only.
 */
import {
  gateOf,
  mapsHint,
  mapsTarget,
  mapsUrl,
  placeLabel,
  siteWithGate,
  spaceOf,
  walkMinutesBetween,
  type Wayfinding,
} from '../wayfinding';

const FACILITY = '0198c0de-0000-7000-8000-0000000000f1';
const OTHER = '0198c0de-0000-7000-8000-0000000000f2';
const GATE_B = '0198c0de-0000-7000-8000-00000000a002';
const FIELD_2 = '0198c0de-0000-7000-8000-00000000b002';
const COURT_1 = '0198c0de-0000-7000-8000-00000000b003';
const FIELD_5 = '0198c0de-0000-7000-8000-00000000b005';

export function wayfinding(over: Partial<Wayfinding> = {}): Wayfinding {
  return {
    facilityId: FACILITY,
    gates: [
      {
        id: GATE_B,
        facilityId: FACILITY,
        name: 'Gate B',
        latitude: 36.1146,
        longitude: -115.1728,
        revision: 1,
      },
    ],
    spaces: [
      { resourceId: FIELD_2, name: 'Field 2', gateId: GATE_B, gateRevision: 1 },
      { resourceId: COURT_1, name: 'Indoor court 1', gateId: null, gateRevision: null },
      { resourceId: FIELD_5, name: 'Field 5', gateId: null, gateRevision: null },
    ],
    walkTimes: [
      {
        id: '0198c0de-0000-7000-8000-00000000c001',
        facilityId: FACILITY,
        fromGateId: null,
        fromResourceId: COURT_1,
        toResourceId: FIELD_2,
        minutes: 4,
        revision: 1,
      },
      {
        id: '0198c0de-0000-7000-8000-00000000c002',
        facilityId: FACILITY,
        fromGateId: GATE_B,
        fromResourceId: null,
        toResourceId: FIELD_5,
        minutes: 6,
        revision: 1,
      },
    ],
    availableActions: [],
    ...over,
  };
}

describe('handoff M 1b: the gate a space is reached through', () => {
  const data = wayfinding();

  it('a game finds its field by id, a session by the exact name of its place', () => {
    expect(gateOf(data, { facilityId: FACILITY, resourceId: FIELD_2 })?.name).toBe('Gate B');
    expect(gateOf(data, { facilityId: FACILITY, name: ' Field 2 ' })?.name).toBe('Gate B');
    // A label may qualify the space after " · " ("Court 2 · Indoor"); nothing looser is matched.
    expect(gateOf(data, { facilityId: FACILITY, name: 'Field 2 · North side' })?.name).toBe(
      'Gate B',
    );
    // Letter case and punctuation are not told apart; other words are.
    expect(gateOf(data, { facilityId: FACILITY, name: 'field 2' })?.name).toBe('Gate B');
    expect(spaceOf(data, { facilityId: FACILITY, name: 'Indoor court, 1' })?.resourceId).toBe(
      COURT_1,
    );
    expect(gateOf(data, { facilityId: FACILITY, name: 'Field 2 (north half)' })).toBeNull();
    expect(gateOf(data, { facilityId: FACILITY, name: 'Field 20' })).toBeNull();
    expect(gateOf(data, { facilityId: FACILITY, name: 'Annex · Field 2' })).toBeNull();
  });

  it('a session with the id of its space matches by id, whatever its label says; the label is the fallback', () => {
    // The id decides: a label reworded by staff ("Pitch two") no longer matters.
    expect(
      spaceOf(data, { facilityId: FACILITY, resourceId: FIELD_2, name: 'Pitch two' })?.resourceId,
    ).toBe(FIELD_2);
    // The id wins over a label that names another recorded space.
    expect(
      spaceOf(data, { facilityId: FACILITY, resourceId: FIELD_2, name: 'Field 5' })?.resourceId,
    ).toBe(FIELD_2);
    // An id the facility's wayfinding does not record falls back to the label; so does no id.
    expect(
      spaceOf(data, { facilityId: FACILITY, resourceId: OTHER, name: 'Field 5' })?.resourceId,
    ).toBe(FIELD_5);
    expect(
      spaceOf(data, { facilityId: FACILITY, resourceId: null, name: 'Field 5' })?.resourceId,
    ).toBe(FIELD_5);
    expect(spaceOf(data, { facilityId: FACILITY, resourceId: OTHER, name: 'Nowhere' })).toBeNull();
    expect(
      walkMinutesBetween(
        data,
        { facilityId: FACILITY, resourceId: FIELD_2, name: 'Pitch two' },
        { facilityId: FACILITY, resourceId: null, name: 'Field 5' },
      ),
    ).toBe(
      walkMinutesBetween(
        data,
        { facilityId: FACILITY, resourceId: FIELD_2 },
        { facilityId: FACILITY, resourceId: FIELD_5 },
      ),
    );
  });

  it('shows no gate when none is recorded, the read is missing, or it is another facility’s', () => {
    expect(gateOf(data, { facilityId: FACILITY, resourceId: COURT_1 })).toBeNull();
    expect(gateOf(undefined, { facilityId: FACILITY, resourceId: FIELD_2 })).toBeNull();
    expect(gateOf(data, { facilityId: OTHER, resourceId: FIELD_2 })).toBeNull();
    expect(gateOf(data, { facilityId: null, name: 'Field 2' })).toBeNull();
  });

  it('two spaces of one name are not told apart by a label: nothing is guessed', () => {
    const twins = wayfinding({
      spaces: [
        { resourceId: FIELD_2, name: 'Court', gateId: GATE_B, gateRevision: 1 },
        { resourceId: COURT_1, name: 'Court', gateId: null, gateRevision: null },
      ],
    });
    expect(spaceOf(twins, { facilityId: FACILITY, name: 'Court' })).toBeNull();
    expect(spaceOf(twins, { facilityId: FACILITY, resourceId: FIELD_2 })?.gateId).toBe(GATE_B);
  });

  it('reads "North Complex · Gate B", and the site alone without a gate', () => {
    expect(siteWithGate('North Complex', data.gates[0] ?? null)).toBe('North Complex · Gate B');
    expect(siteWithGate('', data.gates[0] ?? null)).toBe('Gate B');
    expect(siteWithGate('North Complex', null)).toBe('North Complex');
  });
});

describe('INTERACTIONS 1b row 4: Directions opens the gate pin, not the street address', () => {
  const gate = wayfinding().gates[0] ?? null;

  it('targets the gate’s pin with its name when a gate is recorded', () => {
    const target = mapsTarget(gate, 'North Complex', '1 Park Way, Las Vegas');
    expect(target).toEqual({
      kind: 'pin',
      latitude: 36.1146,
      longitude: -115.1728,
      label: 'Gate B, North Complex',
    });
    expect(mapsUrl(target!, 'ios')).toBe(
      'maps:0,0?ll=36.1146,-115.1728&q=Gate%20B%2C%20North%20Complex',
    );
    expect(mapsUrl(target!, 'android')).toBe(
      'geo:36.1146,-115.1728?q=36.1146,-115.1728(Gate%20B%2C%20North%20Complex)',
    );
    expect(mapsUrl(target!, 'web')).toBe(
      'https://maps.apple.com/?ll=36.1146,-115.1728&q=Gate%20B%2C%20North%20Complex',
    );
    expect(mapsHint(target)).toBe('Opens your maps app at Gate B, North Complex');
  });

  it('falls back to the facility address with no gate, and to nothing with neither', () => {
    const target = mapsTarget(null, 'North Complex', '1 Park Way, Las Vegas');
    expect(target).toEqual({ kind: 'address', query: '1 Park Way, Las Vegas' });
    expect(mapsUrl(target!, 'ios')).toBe('maps:0,0?q=1%20Park%20Way%2C%20Las%20Vegas');
    expect(mapsHint(target)).toBe('Opens your maps app at the facility');
    expect(mapsTarget(null, null, null)).toBeNull();
  });
});

describe('handoff M 1h: walking minutes between two spaces', () => {
  const data = wayfinding();
  const field2 = { facilityId: FACILITY, resourceId: FIELD_2 };
  const court = { facilityId: FACILITY, name: 'Indoor court 1' };

  it('reads the same both ways, by id or by name', () => {
    expect(walkMinutesBetween(data, field2, court)).toBe(4);
    expect(walkMinutesBetween(data, court, field2)).toBe(4);
  });

  it('is null when no walk is recorded for the pair: a gate walk is not a walk between spaces', () => {
    expect(
      walkMinutesBetween(data, field2, { facilityId: FACILITY, resourceId: FIELD_5 }),
    ).toBeNull();
    expect(walkMinutesBetween(data, field2, field2)).toBeNull();
    expect(walkMinutesBetween(undefined, field2, court)).toBeNull();
    expect(
      walkMinutesBetween(data, field2, { facilityId: OTHER, name: 'Indoor court 1' }),
    ).toBeNull();
  });
});

describe('family walkthrough: the place a session is named by', () => {
  const data = wayfinding();

  it('names the recorded space its id names when the label names another ("Field 2", not "Fields")', () => {
    expect(placeLabel(data, { facilityId: FACILITY, resourceId: FIELD_2, name: 'Fields' })).toBe(
      'Field 2',
    );
    expect(placeLabel(data, { facilityId: FACILITY, resourceId: FIELD_2, name: null })).toBe(
      'Field 2',
    );
  });

  it('keeps a label that names the same space, and any label without a recorded space for the id', () => {
    expect(
      placeLabel(data, { facilityId: FACILITY, resourceId: FIELD_2, name: 'Field 2 · North side' }),
    ).toBe('Field 2 · North side');
    expect(
      placeLabel(data, {
        facilityId: FACILITY,
        resourceId: '0198c0de-0000-7000-8000-00000000b0ff',
        name: 'Fields',
      }),
    ).toBe('Fields');
    expect(placeLabel(data, { facilityId: OTHER, resourceId: FIELD_2, name: 'Fields' })).toBe(
      'Fields',
    );
    expect(
      placeLabel(undefined, { facilityId: FACILITY, resourceId: FIELD_2, name: 'Fields' }),
    ).toBe('Fields');
  });
});
