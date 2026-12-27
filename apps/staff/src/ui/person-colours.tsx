/**
 * The colour a family chose for a person (SPK-IAM-008 **Proposed**, amendment PA-21, capability
 * `person_colours`, DEC-125), for every `Avatar` of the dashboard.
 *
 * While the organization's switch is off (or outside `<PersonColoursProvider>`, as in a component
 * test) nothing is read and every avatar keeps the colour derived from the person's id. With it
 * on, an avatar asks for its person's colour by id: the ids asked for in one moment are read
 * together with `GET /v1/person-names` (names only, no date of birth or contacts, §4.14; people
 * the viewer may not read are simply left out and keep the derived colour). A screen whose own
 * read already carries the colour (the coach's attendance list) hands it over with `put`, so a
 * role that may not read person names still sees the family's choice.
 *
 * The colour is never the only cue: the name is always beside the avatar (SPK-UX-009).
 */
import type { Schema } from '@sportspark/api-client';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { usePermissions } from '../api/permissions';
import { useApi } from '../providers/AppProviders';

export type PersonColourKey = Schema<'PersonColour'>;

/** The order of `--person-1` to `--person-5` in styles.css. */
export const PERSON_COLOUR_KEYS: readonly PersonColourKey[] = [
  'pink',
  'blue',
  'orange',
  'teal',
  'purple',
];

/** The `--person-N` index (1 to 5) of a chosen colour. */
export function indexOfColour(colour: PersonColourKey): number {
  return PERSON_COLOUR_KEYS.indexOf(colour) + 1;
}

export const PERSON_COLOURS_CAPABILITY = 'person_colours';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BATCH = 100;

export interface PersonColourStore {
  /** The chosen colour, null when none (or not readable), undefined while unknown. */
  get(personId: string): PersonColourKey | null | undefined;
  /** Ask for a person's colour (read with the others asked for in the same moment). */
  want(personId: string): void;
  /** A colour that came with another read (the attendance list). */
  put(personId: string, colour: PersonColourKey | null): void;
  subscribe(listener: () => void): () => void;
}

const OFF: PersonColourStore = {
  get: () => null,
  want: () => undefined,
  put: () => undefined,
  subscribe: () => () => undefined,
};

type ReadColours = (ids: readonly string[]) => Promise<ReadonlyMap<string, PersonColourKey | null>>;

export function createPersonColourStore(read: ReadColours): PersonColourStore {
  const known = new Map<string, PersonColourKey | null>();
  const listeners = new Set<() => void>();
  let queue = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const notify = () => listeners.forEach((listener) => listener());
  const flush = async () => {
    timer = null;
    const ids = [...queue].filter((id) => !known.has(id));
    queue = new Set();
    for (let i = 0; i < ids.length; i += BATCH) {
      const chunk = ids.slice(i, i + BATCH);
      let found: ReadonlyMap<string, PersonColourKey | null> = new Map();
      try {
        found = await read(chunk);
      } catch {
        // The colour is decoration: a failed read leaves the derived colour, with no error shown.
      }
      for (const id of chunk) if (!known.has(id)) known.set(id, found.get(id) ?? null);
    }
    if (ids.length > 0) notify();
  };
  return {
    get: (personId) => known.get(personId),
    want(personId) {
      if (!UUID.test(personId) || known.has(personId) || queue.has(personId)) return;
      queue.add(personId);
      timer ??= setTimeout(() => void flush(), 20);
    },
    put(personId, colour) {
      if (known.get(personId) === colour && known.has(personId)) return;
      known.set(personId, colour);
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

const PersonColoursContext = createContext<PersonColourStore>(OFF);

export function PersonColoursProvider({ children }: { children: ReactNode }) {
  const api = useApi();
  const enabled = usePermissions().isCapabilityEnabled(PERSON_COLOURS_CAPABILITY) === true;
  const store = useMemo(
    () =>
      enabled
        ? createPersonColourStore(async (ids) => {
            const response = await api.request('get', '/person-names', {
              query: { ids: [...ids] },
            });
            return new Map(response.data.items.map((n) => [n.personId, n.colour ?? null]));
          })
        : OFF,
    [api, enabled],
  );
  return <PersonColoursContext.Provider value={store}>{children}</PersonColoursContext.Provider>;
}

export function usePersonColourStore(): PersonColourStore {
  return useContext(PersonColoursContext);
}

/** The colour the family chose for this person; null when none, unknown or the switch is off. */
export function useChosenPersonColour(personId: string | undefined): PersonColourKey | null {
  const store = useContext(PersonColoursContext);
  const colour = useSyncExternalStore(
    store.subscribe,
    () => (personId ? store.get(personId) : null) ?? null,
  );
  useEffect(() => {
    if (personId) store.want(personId);
  }, [store, personId]);
  return colour;
}

/** Hands over colours that came with a screen's own read (no effect while the switch is off). */
export function usePersonColoursFrom(
  people: readonly { personId: string; colour?: PersonColourKey | null }[] | undefined,
): void {
  const store = useContext(PersonColoursContext);
  useEffect(() => {
    for (const person of people ?? []) {
      if (person.colour !== undefined) store.put(person.personId, person.colour);
    }
  }, [store, people]);
}
