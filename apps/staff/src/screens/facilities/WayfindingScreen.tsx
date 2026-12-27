/**
 * Gates and walk times (SPK-UX-004, SPK-SCHED-008; `GET /v1/facilities/{id}/wayfinding`). How a
 * visitor reaches a space, as recorded facts the parent app shows ("North Complex · Gate B",
 * Directions to the gate's pin, "a 4 min walk"). Per facility:
 *
 * - Gates: a name and a map pin (latitude and longitude). Add, rename or move, remove. Removing a
 *   gate also removes what was recorded through it, and says how much.
 * - The gate each space is reached through: chosen from the gates, or none.
 * - Walking minutes, as walked: between two spaces (one record, read both ways) or from a gate to
 *   a space. Nothing is estimated; a pair with no record shows nothing in the parent app.
 *
 * The read says whether the viewer may maintain them (`availableActions`); without it the facts
 * are read only. Every change is sent with the revision that was read (§4.9).
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { SelectField, TextField } from '../../ui/FormFields';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { CommandError } from '../../features/schedule-facilities/CommandError';
import {
  FacilityGate,
  type FacilityContext,
} from '../../features/schedule-facilities/facility-scope';
import {
  parseCoordinate,
  parseMinutes,
  pinText,
  walkLabel,
  type Wayfinding,
} from './wayfinding-model';

type Gate = Schema<'FacilityGate'>;
type Space = Schema<'WayfindingSpace'>;
type WalkTime = Schema<'WalkTime'>;

const WAYFINDING_KEY = ['api', '/facilities/{id}/wayfinding'] as const;
const INVALIDATES = [WAYFINDING_KEY] as const;

function GateForm({ facility, gate, onDone }: { facility: string; gate?: Gate; onDone(): void }) {
  const { online } = useApp();
  const [name, setName] = useState(gate?.name ?? '');
  const [latitude, setLatitude] = useState(gate ? String(gate.latitude) : '');
  const [longitude, setLongitude] = useState(gate ? String(gate.longitude) : '');
  const [attempted, setAttempted] = useState(false);
  const create = useApiCommand('post', '/facility-gates', { invalidate: INVALIDATES });
  const update = useApiCommand('patch', '/facility-gates/{id}', { invalidate: INVALIDATES });
  const command = gate ? update : create;
  const lat = parseCoordinate(latitude, 90);
  const lng = parseCoordinate(longitude, 180);
  const nameError = name.trim() ? null : 'Enter the name on the gate.';
  const latError = lat === null ? 'Enter a latitude between -90 and 90.' : null;
  const lngError = lng === null ? 'Enter a longitude between -180 and 180.' : null;
  const submit = () => {
    setAttempted(true);
    if (nameError || lat === null || lng === null) return;
    const body = { name: name.trim(), latitude: lat, longitude: lng };
    const sent = gate
      ? update.submit({
          path: { id: gate.id },
          body: { ...body, expectedRevision: gate.revision },
        })
      : create.submit({ body: { ...body, facilityId: facility } });
    void sent.then(onDone).catch(() => undefined);
  };
  const title = gate ? `Change ${gate.name}` : 'Add a gate';
  return (
    <section aria-label={title} className="form">
      <h5>{title}</h5>
      <TextField
        label="Name"
        required
        value={name}
        onChange={setName}
        hint="As it is signed at the facility, for example Gate B."
        error={attempted ? nameError : null}
      />
      <TextField
        label="Latitude"
        required
        value={latitude}
        onChange={setLatitude}
        hint="Decimal degrees of the map pin, for example 36.114647."
        error={attempted ? latError : null}
      />
      <TextField
        label="Longitude"
        required
        value={longitude}
        onChange={setLongitude}
        hint="Decimal degrees of the map pin, for example -115.172813."
        error={attempted ? lngError : null}
      />
      <span className="field-row">
        <Button busy={command.isProcessing} disabled={!online} onClick={submit}>
          {gate ? 'Save the gate' : 'Add the gate'}
        </Button>
        {gate ? (
          <Button variant="secondary" disabled={command.isProcessing} onClick={onDone}>
            Cancel
          </Button>
        ) : null}
      </span>
      {command.error ? (
        <CommandError
          error={command.error}
          onRetry={submit}
          action={gate ? 'Changing the gate' : 'Adding the gate'}
        />
      ) : null}
    </section>
  );
}

function Gates({ data, manage }: { data: Wayfinding; manage: boolean }) {
  const { online } = useApp();
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);
  const remove = useApiCommand('post', '/facility-gates/{id}/remove', { invalidate: INVALIDATES });
  const confirmRemove = (gate: Gate) => {
    void remove
      .submit({ path: { id: gate.id }, body: { expectedRevision: gate.revision } })
      .then((outcome) => {
        setRemoving(null);
        setRemoved(
          `${gate.name} was removed, with ${outcome.removedSpaceLinks} space ${
            outcome.removedSpaceLinks === 1 ? 'link' : 'links'
          } and ${outcome.removedWalkTimes} walk ${
            outcome.removedWalkTimes === 1 ? 'time' : 'times'
          } recorded through it.`,
        );
      })
      .catch(() => undefined);
  };
  const spacesAt = (gate: Gate) => data.spaces.filter((space) => space.gateId === gate.id).length;
  return (
    <section aria-labelledby="gates-title">
      <h4 id="gates-title">Gates</h4>
      {data.gates.length === 0 ? (
        <p className="caption">
          No gates are recorded. Directions in the parent app open the facility address.
        </p>
      ) : (
        <ul className="list" aria-label="Gates">
          {data.gates.map((gate) => (
            <li key={gate.id}>
              <div className="row-text">
                <span className="row-title">{gate.name}</span>
                <span className="caption">
                  Map pin {pinText(gate)} · {spacesAt(gate)}{' '}
                  {spacesAt(gate) === 1 ? 'space' : 'spaces'}
                </span>
                {editing === gate.id ? (
                  <GateForm
                    facility={data.facilityId}
                    gate={gate}
                    onDone={() => setEditing(null)}
                  />
                ) : null}
                {removing === gate.id ? (
                  <div role="group" aria-label={`Remove ${gate.name}`}>
                    <p>
                      Removing {gate.name} also removes the gate from {spacesAt(gate)}{' '}
                      {spacesAt(gate) === 1 ? 'space' : 'spaces'} and every walk time from it.
                    </p>
                    <span className="field-row">
                      <Button
                        busy={remove.isProcessing}
                        disabled={!online}
                        onClick={() => confirmRemove(gate)}
                      >
                        Remove the gate
                      </Button>
                      <Button variant="secondary" onClick={() => setRemoving(null)}>
                        Keep it
                      </Button>
                    </span>
                    {remove.error ? (
                      <CommandError
                        error={remove.error}
                        onRetry={() => confirmRemove(gate)}
                        action="Removing the gate"
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
              {manage && editing !== gate.id && removing !== gate.id ? (
                <span className="field-row">
                  <Button
                    variant="secondary"
                    aria-label={`Change ${gate.name}`}
                    onClick={() => setEditing(gate.id)}
                  >
                    Change
                  </Button>
                  <Button
                    variant="secondary"
                    aria-label={`Remove ${gate.name}`}
                    onClick={() => {
                      remove.reset();
                      setRemoved(null);
                      setRemoving(gate.id);
                    }}
                  >
                    Remove
                  </Button>
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {removed ? <p role="status">{removed}</p> : null}
      {manage ? <GateForm facility={data.facilityId} onDone={() => undefined} /> : null}
    </section>
  );
}

function SpaceGateRow({
  data,
  space,
  manage,
}: {
  data: Wayfinding;
  space: Space;
  manage: boolean;
}) {
  const { online } = useApp();
  const set = useApiCommand('post', '/space-gates', { invalidate: INVALIDATES });
  const gateName = data.gates.find((gate) => gate.id === space.gateId)?.name ?? null;
  const choose = (gateId: string) => {
    void set
      .submit({
        body: {
          facilityId: data.facilityId,
          resourceId: space.resourceId,
          gateId: gateId || null,
          ...(space.gateRevision !== null ? { expectedRevision: space.gateRevision } : {}),
        },
      })
      .catch(() => undefined);
  };
  return (
    <li>
      <div className="row-text">
        <span className="row-title">{space.name}</span>
        {manage ? (
          <SelectField
            label={`Gate for ${space.name}`}
            value={space.gateId ?? ''}
            onChange={choose}
            disabled={!online || set.isProcessing || data.gates.length === 0}
            placeholder="No gate recorded"
            options={data.gates.map((gate) => ({ value: gate.id, label: gate.name }))}
          />
        ) : (
          <span className="caption">{gateName ?? 'No gate recorded'}</span>
        )}
        {set.error ? (
          <CommandError error={set.error} action={`Recording the gate for ${space.name}`} />
        ) : null}
      </div>
    </li>
  );
}

function WalkTimeRow({
  data,
  walk,
  manage,
}: {
  data: Wayfinding;
  walk: WalkTime;
  manage: boolean;
}) {
  const { online } = useApp();
  const set = useApiCommand('post', '/walk-times', { invalidate: INVALIDATES });
  const label = walkLabel(data, walk);
  const remove = () => {
    void set
      .submit({
        body: {
          facilityId: data.facilityId,
          ...(walk.fromGateId ? { fromGateId: walk.fromGateId } : {}),
          ...(walk.fromResourceId ? { fromResourceId: walk.fromResourceId } : {}),
          toResourceId: walk.toResourceId,
          minutes: null,
          expectedRevision: walk.revision,
        },
      })
      .catch(() => undefined);
  };
  return (
    <li>
      <div className="row-text">
        <span className="row-title">{label}</span>
        <span className="caption">{walk.minutes} min walk</span>
        {set.error ? <CommandError error={set.error} action="Removing the walk time" /> : null}
      </div>
      {manage ? (
        <Button
          variant="secondary"
          aria-label={`Remove the walk time ${label}`}
          busy={set.isProcessing}
          disabled={!online}
          onClick={remove}
        >
          Remove
        </Button>
      ) : null}
    </li>
  );
}

function WalkTimeForm({ data }: { data: Wayfinding }) {
  const { online } = useApp();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [minutes, setMinutes] = useState('');
  const [attempted, setAttempted] = useState(false);
  const set = useApiCommand('post', '/walk-times', { invalidate: INVALIDATES });
  const [kind, fromId] = from.split(':') as ['gate' | 'space' | '', string | undefined];
  const whole = parseMinutes(minutes);
  const existing = data.walkTimes.find((walk) =>
    kind === 'gate'
      ? walk.fromGateId === fromId && walk.toResourceId === to
      : (walk.fromResourceId === fromId && walk.toResourceId === to) ||
        (walk.fromResourceId === to && walk.toResourceId === fromId),
  );
  const fromError = from ? null : 'Choose where the walk starts.';
  const toError = !to
    ? 'Choose the space the walk ends at.'
    : kind === 'space' && fromId === to
      ? 'Choose two different spaces.'
      : null;
  const minutesError = whole === null ? 'Enter whole minutes from 1 to 120.' : null;
  const submit = () => {
    setAttempted(true);
    if (fromError || toError || whole === null || !fromId) return;
    void set
      .submit({
        body: {
          facilityId: data.facilityId,
          ...(kind === 'gate' ? { fromGateId: fromId } : { fromResourceId: fromId }),
          toResourceId: to,
          minutes: whole,
          ...(existing ? { expectedRevision: existing.revision } : {}),
        },
      })
      .then(() => {
        setFrom('');
        setTo('');
        setMinutes('');
        setAttempted(false);
      })
      .catch(() => undefined);
  };
  const spaces = data.spaces.map((space) => ({ value: space.resourceId, label: space.name }));
  return (
    <section aria-label="Record a walk time" className="form">
      <h5>Record a walk time</h5>
      <SelectField
        label="From"
        required
        value={from}
        onChange={setFrom}
        placeholder="Choose a gate or a space"
        options={[
          ...data.gates.map((gate) => ({ value: `gate:${gate.id}`, label: gate.name })),
          ...spaces.map((space) => ({ value: `space:${space.value}`, label: space.label })),
        ]}
        error={attempted ? fromError : null}
      />
      <SelectField
        label="To"
        required
        value={to}
        onChange={setTo}
        placeholder="Choose a space"
        options={spaces}
        error={attempted ? toError : null}
      />
      <TextField
        label="Minutes"
        required
        value={minutes}
        onChange={setMinutes}
        hint="Whole minutes, as walked. Between two spaces it reads the same both ways."
        error={attempted ? minutesError : null}
      />
      {existing ? (
        <p className="caption">
          {existing.minutes} min is recorded for this walk; saving replaces it.
        </p>
      ) : null}
      <Button busy={set.isProcessing} disabled={!online} onClick={submit}>
        Save the walk time
      </Button>
      {set.error ? (
        <CommandError error={set.error} onRetry={submit} action="Recording the walk time" />
      ) : null}
    </section>
  );
}

function WayfindingFacts({ facility }: { facility: FacilityContext }) {
  const wayfinding = useApiQuery({
    path: '/facilities/{id}/wayfinding',
    request: { path: { id: facility.id } },
  });
  return (
    <QueryBoundary
      query={wayfinding}
      label="gates and walk times"
      isEmpty={() => false}
      empty={{ title: 'Nothing recorded', description: 'No gates or walk times are recorded.' }}
      unavailableOffline={['changing gates or walk times']}
    >
      {(data) => {
        const manage = data.availableActions.includes('manage');
        return (
          <>
            {manage ? null : (
              <p className="caption">
                You can read these facts. Changing them needs the facilities role at this facility.
              </p>
            )}
            <div className="card">
              <Gates data={data} manage={manage} />
            </div>
            <div className="card">
              <section aria-labelledby="space-gates-title">
                <h4 id="space-gates-title">The gate for each space</h4>
                {data.spaces.length === 0 ? (
                  <p className="caption">
                    {manage
                      ? 'Spaces appear here once they are in the resource inventory.'
                      : 'No space has a gate or a walk time recorded.'}
                  </p>
                ) : (
                  <ul className="list" aria-label="The gate for each space">
                    {data.spaces.map((space) => (
                      <SpaceGateRow
                        key={space.resourceId}
                        data={data}
                        space={space}
                        manage={manage}
                      />
                    ))}
                  </ul>
                )}
              </section>
            </div>
            <div className="card">
              <section aria-labelledby="walk-times-title">
                <h4 id="walk-times-title">Walk times</h4>
                {data.walkTimes.length === 0 ? (
                  <p className="caption">
                    No walk times are recorded. The parent app names both places without one.
                  </p>
                ) : (
                  <ul className="list" aria-label="Walk times">
                    {data.walkTimes.map((walk) => (
                      <WalkTimeRow key={walk.id} data={data} walk={walk} manage={manage} />
                    ))}
                  </ul>
                )}
                {manage ? <WalkTimeForm data={data} /> : null}
              </section>
            </div>
          </>
        );
      }}
    </QueryBoundary>
  );
}

export function WayfindingScreen() {
  return (
    <section aria-labelledby="wayfinding-title" className="facilities-screen">
      <h3 id="wayfinding-title">Gates and walk times</h3>
      <p className="caption">
        What families see for getting to a space: the gate, directions to its map pin, and the walk
        between two spaces on a back-to-back day. Only what is recorded here is shown.
      </p>
      <FacilityGate purpose="see its gates and walk times">
        {(facility) => <WayfindingFacts facility={facility} />}
      </FacilityGate>
    </section>
  );
}
