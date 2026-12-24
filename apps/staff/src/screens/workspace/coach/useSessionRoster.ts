/**
 * The children of the coach's session, as the tiles, the release and the injury report need them
 * (staff S 2d, S 3g, S 4d; SPK-ENTRY-001, SPK-ENTRY-005, ENT-01, SPK-UX-007):
 *
 * - `GET /v1/attendance` gives each person's current state and history, named (ENT-01), and the
 *   participants the session expects (`expected`, when the read carries it); otherwise confirmed
 *   enrollments and session bookings name who is expected, for a role that holds those lists
 *   (`useExpectedFallback`, never the coach), through `GET /v1/person-names`; and
 *   who the desk was told is not coming (`notComing`, PA-19, SPK-ENTRY-009), by name only;
 * - the offering's name and the session's place (`GET /v1/offerings/{id}`,
 *   `GET /v1/offerings/{id}/sessions`), read as the coach may (child-safe view);
 * - flags: which children have care notes, by kind only, and which miss a waiver the offering
 *   requires, by its title (`GET /v1/attendance/care-flags`, nothing audited; at most `FLAG_READS`
 *   children). A coach never reads a person's waivers themselves.
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { useApiQuery } from '../../../api/useApiQuery';
import { attendanceQuery, type ActivityRef } from '../../../features/operations/activity';
import { careFlagsUnread } from '../../../features/operations/CareNotes';
import { usePersonNames } from '../../../features/operations/context';
import { useExpectedFallback } from '../../../features/operations/expected';
import { useApp } from '../../../providers/AppProviders';
import { usePersonColoursFrom } from '../../../ui/person-colours';
import { byName } from './tile-model';
import type { TileChild } from './useTileAttendance';

type PersonAttendance = Schema<'PersonAttendance'>;

/** The API answers the flags of at most this many people at a time. */
const FLAG_READS = 60;

export interface RosterChild extends TileChild {
  givenName: string | null;
  familyName: string | null;
  careKinds: ReadonlyArray<'allergy' | 'care_instruction'>;
  /** Titles of required waivers that are missing or lapsed. */
  missingForms: readonly string[];
  /** The desk was told this child is not coming (an expectation, not an observation). */
  notComing: boolean;
}

export function useSessionRoster(
  activity: ActivityRef | null,
  /** `refetchEvery`: read the attendance again while a screen shows what others record (ms). */
  options: { refetchEvery?: number } = {},
) {
  const { online } = useApp();
  const isSession = activity?.type === 'session';
  const offeringId = isSession ? activity.offeringId : null;
  const sessionId = isSession ? activity.sessionId : null;
  const attendance = useApiQuery({
    path: '/attendance',
    request: {
      query: activity ? attendanceQuery(activity) : { activityType: 'event', activityId: '' },
    },
    enabled: !!activity,
    refetchInterval: options.refetchEvery ?? false,
  });
  // The colour a family chose comes with the attendance names (SPK-IAM-008, Proposed; PA-21).
  usePersonColoursFrom(attendance.data?.people);
  usePersonColoursFrom(attendance.data?.expected ?? undefined);
  // Only when the attendance read does not say who is expected, and only for a role that holds
  // the lists (never the coach): confirmed enrollments and bookings (tour issue 3-2).
  const fallback = useExpectedFallback(activity, null, attendance.data);
  const offering = useApiQuery({
    path: '/offerings/{id}',
    request: { path: { id: offeringId ?? '' } },
    enabled: !!offeringId,
    staleTime: 10 * 60_000,
  });
  const sessions = useApiQuery({
    path: '/offerings/{id}/sessions',
    request: { path: { id: offeringId ?? '' } },
    enabled: !!offeringId,
    staleTime: 10 * 60_000,
  });

  const base = useMemo(() => {
    const byId = new Map<
      string,
      {
        record: PersonAttendance | null;
        given: string | null;
        family: string | null;
        name: string | null;
      }
    >();
    for (const p of attendance.data?.people ?? []) {
      byId.set(p.personId, {
        record: p,
        given: p.givenName,
        family: p.familyName,
        name: p.displayName,
      });
    }
    for (const e of attendance.data?.expected ?? []) {
      const known = byId.get(e.personId);
      byId.set(e.personId, {
        record: known?.record ?? null,
        given: known?.given ?? e.givenName,
        family: known?.family ?? e.familyName,
        name: known?.name ?? e.displayName,
      });
    }
    // PA-19 (SPK-ENTRY-009): a child noted not coming still has a tile, named by the read.
    for (const n of attendance.data?.notComing ?? []) {
      const known = byId.get(n.personId);
      byId.set(n.personId, {
        record: known?.record ?? null,
        given: known?.given ?? n.givenName,
        family: known?.family ?? n.familyName,
        name: known?.name ?? n.displayName,
      });
    }
    for (const personId of fallback.personIds) {
      if (!byId.has(personId)) {
        byId.set(personId, { record: null, given: null, family: null, name: null });
      }
    }
    return byId;
  }, [attendance.data, fallback.personIds]);

  const unnamed = useMemo(
    () => [...base.entries()].filter(([, v]) => !v.name).map(([id]) => id),
    [base],
  );
  const names = usePersonNames(unnamed);
  const ids = useMemo(() => [...base.keys()].sort(), [base]);

  const flags = useApiQuery({
    path: '/attendance/care-flags',
    request: {
      query: {
        activityType: 'session',
        activityId: sessionId ?? '',
        offeringId: offeringId ?? undefined,
        personIds: ids.slice(0, FLAG_READS),
      },
    },
    enabled: isSession && ids.length > 0,
    staleTime: 60_000,
  });
  const notComing = attendance.data?.notComing;
  const children: RosterChild[] = useMemo(() => {
    const flagged = new Map((flags.data?.items ?? []).map((i) => [i.personId, i]));
    const away = new Set((notComing ?? []).map((n) => n.personId));
    const list = [...base.entries()].map(([personId, v]) => {
      const entry = names.get(personId);
      const fromNames = entry?.status === 'ok' ? entry.name : null;
      const name =
        v.name ?? ([v.given, v.family].filter(Boolean).join(' ') || fromNames || 'Participant');
      return {
        personId,
        name,
        givenName: v.given,
        familyName: v.family,
        record: v.record,
        careKinds: flagged.get(personId)?.kinds ?? [],
        missingForms: flagged.get(personId)?.missingForms ?? [],
        notComing: away.has(personId),
      };
    });
    return byName(list);
  }, [base, names, flags.data, notComing]);

  const session = sessions.data?.find((s) => s.id === sessionId) ?? null;
  return {
    attendance,
    children,
    /** Nobody could say who is registered: an empty list is then not "no children". */
    unavailable: fallback.unavailable,
    offeringName: offering.data?.name ?? null,
    location: session?.location?.label ?? null,
    /** Nobody can tell which child has a care note (or misses a form). */
    flagsUnread: isSession && ids.length > 0 && careFlagsUnread(flags, online),
    retryFlags: () => void flags.refetch(),
  };
}
