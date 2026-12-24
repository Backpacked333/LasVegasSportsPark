/**
 * Undo of a mistaken check-in at the desk (SPK-ENTRY-001, SPK-ENTRY-005, §4.5). Nothing is erased:
 * each of the separate records gets its own correction, with one reason for all of them.
 *
 * 1. the session check-in is withdrawn (`POST /v1/session-checkins/{id}/withdraw`);
 * 2. a "present" mark of that activity is corrected to absent
 *    (`POST /v1/attendance-observations/{id}/corrections`), so the coach does not wait for someone
 *    who never came;
 * 3. the facility arrival is voided (`POST /v1/visits/{id}/void`) when the desk says so. The API
 *    refuses that while another check-in still holds the arrival; the desk then reads that the
 *    arrival stays, and why.
 *
 * Revisions are read again right before each step, so a second try after a lost answer carries on
 * where the first one stopped. A check-in still waiting on this device was never sent: undoing it
 * drops it from the queue and records nothing.
 */
import { presentationForError, type ApiError } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useId, useState } from 'react';
import { usePermissions } from '../../../api/permissions';
import { asApiError, useIntentSend } from '../../../api/useIntentSend';
import { attendanceQuery, type ActivityRef } from '../../../features/operations/activity';
import { useOfflineQueue } from '../../../features/operations/offline/OfflineQueueProvider';
import { useApi, useApp } from '../../../providers/AppProviders';
import { Button } from '../../../ui/Button';
import { Dialog } from '../../../ui/Dialog';
import './desk.css';

export interface UndoableCheckin {
  /** One per person and activity, stable while the desk shows it. */
  key: string;
  facilityId: string;
  personId: string;
  givenName: string;
  name: string;
  /** What they were checked in to; null for an arrival without a check-in. */
  title: string | null;
  activity: ActivityRef | null;
  checkinId: string | null;
  visitId: string | null;
  /** True when this check-in recorded the arrival too; null when the desk cannot know. */
  arrivalRecordedHere: boolean | null;
  /** The group queued on this device while offline (§4.15); null for one recorded online. */
  groupId: string | null;
}

export const UNDO_REASONS = [
  { value: 'wrong_child', label: 'Wrong person', text: 'Checked in by mistake: wrong person' },
  { value: 'not_here', label: 'Not here', text: 'Checked in by mistake: not here' },
  { value: 'duplicate', label: 'Duplicate', text: 'Checked in by mistake: duplicate' },
] as const;
export type UndoReason = (typeof UNDO_REASONS)[number]['value'];

export interface UndoResult {
  key: string;
  givenName: string;
  /** `undone`; `arrival_kept`: withdrawn, but another check-in holds the arrival; `failed`. */
  outcome: 'undone' | 'arrival_kept' | 'failed';
  /** For `failed`: what was already taken back, and why the rest was not. */
  done: ('check-in' | 'attendance mark')[];
  /** The arrival is taken back too: a later check-in records a new one. */
  arrivalRemoved: boolean;
  error: ApiError | null;
}

const INVALIDATE = [
  ['api', '/attendance'],
  ['api', '/visits'],
  ['api', '/facilities/{id}/occupancy'],
  ['api', '/session-checkins/{id}'],
];

/** Whether the viewer's role may take a check-in back at this facility (all three corrections). */
export function useMayUndoCheckin(facilityId: string | null): boolean {
  const permissions = usePermissions();
  const facility = facilityId ?? undefined;
  return (
    permissions.isPermitted('entry.check_in', facility) === true &&
    permissions.isPermitted('entry.void_visit', facility) === true
  );
}

export function useUndoCheckin() {
  const api = useApi();
  const queue = useOfflineQueue();
  const queryClient = useQueryClient();
  const { send } = useIntentSend(INVALIDATE);
  return useCallback(
    async (item: UndoableCheckin, reason: string, removeArrival: boolean): Promise<UndoResult> => {
      const done: UndoResult['done'] = [];
      const base = { key: item.key, givenName: item.givenName, done, arrivalRemoved: false };
      if (item.groupId && queue.discardUnsent(item.groupId)) {
        return { ...base, outcome: 'undone', arrivalRemoved: true, error: null };
      }
      const quiet = { refresh: false };
      try {
        if (item.checkinId) {
          const current = await api.get('/session-checkins/{id}', {
            path: { id: item.checkinId },
          });
          if (current.status !== 'withdrawn') {
            await send(
              `undo-checkin|${item.checkinId}`,
              'post',
              '/session-checkins/{id}/withdraw',
              {
                path: { id: item.checkinId },
                body: { reason, expectedRevision: current.revision },
              },
              quiet,
            );
          }
          done.push('check-in');
        }
        if (item.activity) {
          const attendance = await api.get('/attendance', {
            query: { ...attendanceQuery(item.activity), personId: item.personId },
          });
          const marks = attendance.people.flatMap((p) =>
            p.history.filter(
              (h) =>
                p.currentObservationIds.includes(h.id) &&
                (h.observedState === 'present' || h.observedState === 'late'),
            ),
          );
          for (const mark of marks) {
            await send(
              `undo-mark|${mark.id}`,
              'post',
              '/attendance-observations/{id}/corrections',
              { path: { id: mark.id }, body: { observedState: 'absent', reason } },
              quiet,
            );
          }
          if (marks.length > 0) done.push('attendance mark');
        }
        if (removeArrival) {
          const visits = await api.get('/visits', {
            query: { facilityId: item.facilityId, personId: item.personId, status: 'on_site' },
          });
          const visit = visits.items.find((v) => !item.visitId || v.id === item.visitId);
          if (visit) {
            try {
              await send(
                `undo-visit|${visit.id}`,
                'post',
                '/visits/{id}/void',
                {
                  path: { id: visit.id },
                  body: { reason, expectedRevision: visit.revision },
                },
                quiet,
              );
            } catch (cause) {
              if (heldByAnotherCheckin(asApiError(cause))) {
                return { ...base, outcome: 'arrival_kept', error: null };
              }
              throw cause;
            }
          }
        }
        return { ...base, outcome: 'undone', arrivalRemoved: removeArrival, error: null };
      } catch (cause) {
        return { ...base, outcome: 'failed', error: asApiError(cause) };
      } finally {
        await Promise.all(
          INVALIDATE.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
        );
      }
    },
    [api, queue, queryClient, send],
  );
}

/** The arrival still carries a live check-in (`live_checkins`): it is not voided. */
function heldByAnotherCheckin(error: ApiError): boolean {
  const details = error.details as { code?: unknown } | null | undefined;
  return error.code === 'RESOURCE_CONFLICT' && details?.code === 'live_checkins';
}

/** One plain sentence per person: what was taken back, and what was not. */
export function undoSentence(result: UndoResult): string {
  if (result.outcome === 'undone') return `${result.givenName}: undone.`;
  if (result.outcome === 'arrival_kept') {
    return `${result.givenName}: this check-in is undone. The arrival stays, because another check-in today still uses it.`;
  }
  const why =
    result.error && presentationForError(result.error) === 'unavailable'
      ? 'this record is no longer available to you'
      : (result.error?.message ?? 'the request could not be completed').replace(/\.$/, '');
  return result.done.length > 0
    ? `${result.givenName}: only the ${result.done.join(' and the ')} was taken back, the rest was not: ${why}. Try again.`
    : `${result.givenName}: not undone: ${why}. Try again.`;
}

export function UndoCheckinDialog({
  items,
  onClose,
  onUndone,
}: {
  items: UndoableCheckin[];
  onClose: () => void;
  /** Everyone fully taken back in this dialog, as soon as each answer is in. */
  onUndone: (results: UndoResult[]) => void;
}) {
  const id = useId();
  const { online } = useApp();
  const undo = useUndoCheckin();
  const [chosen, setChosen] = useState<string[]>(items.length === 1 ? [items[0]!.key] : []);
  const [reason, setReason] = useState<UndoReason | null>(null);
  const [removeArrival, setRemoveArrival] = useState(
    items.every((i) => i.arrivalRecordedHere !== false),
  );
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Record<string, UndoResult>>({});
  const settled = (key: string) => results[key] !== undefined && results[key].outcome !== 'failed';
  const toUndo = items.filter((i) => chosen.includes(i.key) && !settled(i.key));
  const needsWifi = !online && toUndo.some((i) => i.groupId === null);
  const names = toUndo.map((i) => i.givenName);
  const hasArrival = items.some((i) => i.groupId === null || online);

  const confirm = async () => {
    const text = UNDO_REASONS.find((r) => r.value === reason)?.text;
    if (!text) return;
    setBusy(true);
    const answers: UndoResult[] = [];
    for (const item of toUndo) {
      const answer = await undo(item, text, removeArrival);
      answers.push(answer);
      setResults((prev) => ({ ...prev, [item.key]: answer }));
    }
    setBusy(false);
    const taken = answers.filter((a) => a.outcome !== 'failed');
    if (taken.length > 0) onUndone(taken);
    if (answers.every((a) => a.outcome === 'undone')) onClose();
  };

  return (
    <Dialog
      labelledBy={`${id}-title`}
      onClose={onClose}
      locked={busy}
      width={460}
      header={
        <h2 id={`${id}-title`}>
          {items.length === 1
            ? items[0]!.checkinId || items[0]!.groupId
              ? `Undo ${items[0]!.givenName}'s check-in?`
              : `Undo ${items[0]!.givenName}'s arrival?`
            : 'Undo a check-in'}
        </h2>
      }
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {Object.keys(results).length > 0 ? 'Close' : 'Keep it'}
          </Button>
          <Button
            busy={busy}
            disabled={toUndo.length === 0 || reason === null || needsWifi}
            onClick={() => void confirm()}
          >
            {names.length === 0
              ? 'Undo'
              : names.length <= 2
                ? `Undo for ${names.join(' and ')}`
                : `Undo for ${names.length} people`}
          </Button>
        </>
      }
    >
      <div className="desk-undo">
        {items.length > 1 ? (
          <fieldset className="desk-undo-set">
            <legend>Who was checked in by mistake?</legend>
            {items.map((i) => (
              <label key={i.key} className="desk-undo-choice">
                <input
                  type="checkbox"
                  checked={chosen.includes(i.key)}
                  disabled={busy || settled(i.key)}
                  onChange={(e) =>
                    setChosen((prev) =>
                      e.target.checked ? [...prev, i.key] : prev.filter((k) => k !== i.key),
                    )
                  }
                />
                <span>
                  {i.name}
                  {i.title ? <span className="caption"> · {i.title}</span> : null}
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
        <fieldset className="desk-undo-set">
          <legend>Why?</legend>
          <div className="desk-undo-reasons">
            {UNDO_REASONS.map((r) => (
              <label key={r.value} className="desk-undo-reason">
                <input
                  type="radio"
                  name={`${id}-reason`}
                  checked={reason === r.value}
                  disabled={busy}
                  onChange={() => setReason(r.value)}
                />
                <span>{r.label}</span>
              </label>
            ))}
          </div>
        </fieldset>
        {hasArrival ? (
          <label className="desk-undo-choice">
            <input
              type="checkbox"
              checked={removeArrival}
              disabled={busy}
              onChange={(e) => setRemoveArrival(e.target.checked)}
            />
            <span>
              Remove the arrival too
              <span className="caption"> · clear this if they are here at the facility</span>
            </span>
          </label>
        ) : null}
        {needsWifi ? (
          <p className="desk-undo-note" role="status">
            This check-in was already sent. Undo it once Wi-Fi is back.
          </p>
        ) : null}
        {Object.values(results).map((r) => (
          <p
            key={r.key}
            className="desk-undo-note"
            data-outcome={r.outcome}
            role={r.outcome === 'failed' ? 'alert' : 'status'}
          >
            {undoSentence(r)}
          </p>
        ))}
        <p className="caption">The mistaken record is kept with your name and the reason.</p>
      </div>
    </Dialog>
  );
}
