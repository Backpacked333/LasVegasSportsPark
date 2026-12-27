/**
 * The field board (S 1a, S 1d): every space of the facility on the dark night surface, with what
 * is on it now (and how far through), or when it is free until and what is next, a day-long mini
 * timeline with a now-line, closures hatched, a red ring on the slot that needs a person, and the
 * space's status in words (✓ In use, ✓ Ready, ✕ Ref needed, ▲ Restricted). Clicking a block (or the
 * row's "next") opens the session drawer. Reads: the facility's operating status and the day's
 * events (SPK-UX-006 field status); restrictions are written out with their reason, colour is
 * never the only signal (SPK-UX-009).
 *
 * Dragging a block moves the booking (INTERACTIONS 1a row 4), by the day timeline's own rules and
 * engine (`useBlockDrag`, `useScheduleMove`; S 3e): 15-minute steps, another time or another
 * space's row; while dragging the old place is marked "was here" and the row says "✓ Free · drop
 * here" or "✕ Clashes with …"; a clash snaps back, Escape cancels; a free drop is checked by the
 * API and waits, "not told yet", for Notify or Undo. Offered on the full board only (not the
 * phone's compact list) to a viewer who may move bookings, on the row of the booking's own space.
 * The board's blocks are too small for edges, so resizing stays on the day timeline. The keyboard
 * path is the session drawer's "Move" form (the block's "Next" button opens it); the drag is a
 * shortcut, never the only way (SPK-UX-009).
 */
import type { Schema } from '@sportspark/api-client';
import { useMemo } from 'react';
import { Link } from 'react-router';
import { buildBlocks, shortClock, type TimelineBlock } from '../schedule/schedule-model';
import { useBlockDrag, type MoveControl } from '../schedule/useBlockDrag';
import { GlassCard } from '../../ui/glass/GlassCard';
import { SkeletonGroup, Skeleton } from '../../ui/Skeleton';
import { STATUS_GLYPHS, type StatusTone } from '../../ui/StatusBadge';
import { pitchOf, progressOf, type FieldPreparationDay } from './field-readiness';
import {
  axisLabel,
  shortTime,
  span,
  spaceNow,
  type ResourceStatus,
  type ScheduledEvent,
} from './today-model';

const KIND_WORDS: Record<ResourceStatus['kind'], string> = {
  pitch: 'Pitch',
  subdivision: 'Half field',
  room: 'Room',
  other: 'Indoor',
};

/** What dragging needs beyond the board's own reads: the schedule's records, for clash feedback. */
export interface BoardMoves {
  control: MoveControl;
  inventory: readonly Schema<'Resource'>[];
  closures: readonly Schema<'Closure'>[];
  holds: readonly Schema<'SlotHold'>[];
}

export interface BoardProps {
  resources: readonly ResourceStatus[] | undefined;
  events: readonly ScheduledEvent[];
  axis: { start: number; end: number; hours: number[] };
  now: Date;
  timeZone: string;
  /** Events whose start needs a person (an uncovered referee or coach). */
  needsPerson: ReadonlySet<string>;
  onOpen: (event: ScheduledEvent) => void;
  loading: boolean;
  /** Phone (S 1d): only spaces with something to say, no timeline. */
  compact?: boolean;
  error?: { code: string } | null;
  onRetry?: () => void;
  /** Present when this viewer may move bookings by dragging (never on the compact board). */
  moves?: BoardMoves;
  /**
   * The field crew's preparations of the day, when readable: a free pitch (or half) not marked
   * ready reads "Not ready", as the session drawer's Field check does (walkthrough issue 6).
   */
  preparations?: FieldPreparationDay;
}

export function rowStatus(
  resource: ResourceStatus,
  now: ReturnType<typeof spaceNow>,
  needsPerson: ReadonlySet<string>,
  field?: { resources: readonly ResourceStatus[]; preparations: FieldPreparationDay | undefined },
): { tone: StatusTone; label: string } {
  const closed = resource.restrictions.find((r) => r.kind === 'closed');
  if (closed || resource.status === 'restricted') return { tone: 'warning', label: 'Restricted' };
  const next = now.current ?? now.next;
  if (next && needsPerson.has(next.id)) return { tone: 'danger', label: 'Ref needed' };
  if (now.current) return { tone: 'success', label: 'In use' };
  // A pitch is ready only once the crew marked it so (the drawer's "Field" check says the same).
  const pitch = field?.preparations ? pitchOf(resource.resourceId, field.resources) : undefined;
  if (pitch && field?.preparations) {
    const progress = progressOf(
      field.preparations.items.find((p) => p.resourceId === pitch.resourceId),
    );
    if (!progress.ready) {
      return {
        tone: 'warning',
        label: `Not ready · ${progress.done} of ${progress.total} checks`,
      };
    }
  }
  return { tone: 'success', label: 'Ready' };
}

export function FieldBoard({
  resources,
  events,
  axis,
  now,
  timeZone,
  needsPerson,
  onOpen,
  loading,
  compact = false,
  error,
  onRetry,
  moves,
  preparations,
}: BoardProps) {
  const move = compact ? undefined : moves?.control;
  const blocks = useMemo(() => buildBlocks(events, []), [events]);
  const blockOf = useMemo(
    () => new Map(blocks.flatMap((b) => (b.event ? [[b.event.id, b] as const] : []))),
    [blocks],
  );
  const heldSlots = useMemo(
    () =>
      (moves?.holds ?? []).map((h) => ({
        id: h.id,
        resourceId: h.resourceId,
        start: Date.parse(h.start),
        end: Date.parse(h.end),
        purpose: h.purpose,
      })),
    [moves?.holds],
  );
  const { drag, trackRef, draggable, onPointerDown, consumeClick } = useBlockDrag({
    blocks,
    closures: moves?.closures ?? [],
    resources: moves?.inventory ?? [],
    heldSlots,
    window: axis,
    timezone: timeZone,
    nowAt: now.getTime(),
    move,
  });
  const pendingMoves = [...(move?.pending.values() ?? [])];
  const nameOf = (id: string) =>
    (resources ?? []).find((r) => r.resourceId === id)?.name ?? 'this space';
  const nowLeft = span(new Date(axis.start).toISOString(), now.toISOString(), axis);
  const nowPct = nowLeft ? nowLeft.width : null;
  const rows = (resources ?? []).map((resource) => {
    const children = (resources ?? [])
      .filter((r) => r.parentResourceId === resource.resourceId)
      .map((r) => r.resourceId);
    const state = spaceNow(resource, events, now, children);
    return {
      resource,
      state,
      status: rowStatus(resource, state, needsPerson, {
        resources: resources ?? [],
        preparations,
      }),
    };
  });
  const shown = compact
    ? rows.filter((r) => r.state.current || r.status.tone !== 'success').slice(0, 4)
    : rows;

  return (
    <GlassCard
      tone="night"
      className="card-flush field-board"
      aria-labelledby="field-board-title"
      data-dragging={drag?.active || undefined}
    >
      <div className="card-head">
        <span className="field-board-title">
          <h3 id="field-board-title">Field board</h3>
          {error ? null : (
            <span className="live-chip" aria-hidden="true">
              <span className="live-dot" />
              Live
            </span>
          )}
        </span>
        {compact ? null : (
          <span className="board-legend" aria-hidden="true">
            <span>
              <i data-legend="now" />
              Now
            </span>
            <span>
              <i data-legend="booked" />
              Booked
            </span>
            <span>
              <i data-legend="closed" />
              Closed
            </span>
          </span>
        )}
      </div>
      {loading ? (
        <SkeletonGroup label="the field board" className="board-loading">
          {[0, 1, 2, 3].map((i) => (
            <div className="board-row" key={i}>
              <Skeleton width={70} height={16} />
              <Skeleton width="60%" />
            </div>
          ))}
        </SkeletonGroup>
      ) : error ? (
        <p className="board-error">
          The field board could not be loaded (code {error.code}).{' '}
          {onRetry ? (
            <button type="button" className="link-button" onClick={onRetry}>
              Try again
            </button>
          ) : null}
        </p>
      ) : rows.length === 0 ? (
        <p className="board-error">No fields or spaces are recorded for this facility.</p>
      ) : (
        <>
          {compact ? null : (
            <div className="board-head" aria-hidden="true">
              <span>Space</span>
              <span>Now</span>
              <span className="board-axis">
                {axis.hours.map((h, i) => (
                  <span key={h}>{axisLabel(h, timeZone, i === axis.hours.length - 1)}</span>
                ))}
              </span>
              <span>Status</span>
            </div>
          )}
          <ul className="board" aria-label="Field board" data-compact={compact || undefined}>
            {shown.map(({ resource, state, status }) => {
              const closed =
                resource.restrictions.find((r) => r.kind === 'closed') ?? resource.restrictions[0];
              const ghost = drag?.active && drag.resourceId === resource.resourceId ? drag : null;
              const arriving = pendingMoves.filter((p) =>
                p.resourceIds.includes(resource.resourceId),
              );
              return (
                <li
                  key={resource.resourceId}
                  data-restricted={closed ? true : undefined}
                  data-alert={status.tone === 'danger' || undefined}
                  data-clash-row={ghost?.clash ? true : undefined}
                  data-drop-row={ghost && !ghost.clash ? true : undefined}
                  data-testid={`board-${resource.resourceId}`}
                >
                  <span className="board-space">
                    <span className="board-space-name">{resource.name}</span>
                    {compact ? null : (
                      <span className="board-space-kind">{KIND_WORDS[resource.kind]}</span>
                    )}
                  </span>
                  <span className="board-now">
                    {closed ? (
                      <>
                        <span className="board-closed">
                          {closed.kind === 'closed' ? 'Closed' : 'Restricted'}: {closed.reason}
                        </span>
                        <span className="board-next">
                          Back by <b>{shortTime(closed.interval.end, timeZone)}</b>
                        </span>
                      </>
                    ) : state.current ? (
                      <>
                        <span className="board-now-title">
                          {state.current.title}
                          {compact && state.minutesLeft !== null
                            ? ` · ${state.minutesLeft} min left`
                            : ''}
                        </span>
                        <span className="board-progress">
                          <span
                            className="board-bar"
                            role="progressbar"
                            aria-label={`${state.current.title} progress`}
                            aria-valuenow={state.progress ?? 0}
                            aria-valuemin={0}
                            aria-valuemax={100}
                          >
                            <span style={{ width: `${state.progress ?? 0}%` }} />
                          </span>
                          {compact ? null : (
                            <span className="board-left">{state.minutesLeft} min left</span>
                          )}
                        </span>
                      </>
                    ) : state.next ? (
                      <>
                        <span className="board-free">
                          Free until {shortTime(state.next.scheduledStart, timeZone)}
                          {compact ? ` · next ${state.next.title}` : ''}
                        </span>
                        {compact ? null : (
                          <span className="board-next">
                            Next{' '}
                            <button
                              type="button"
                              className="board-next-link"
                              onClick={() => onOpen(state.next!)}
                            >
                              {state.next.title}
                            </button>
                          </span>
                        )}
                      </>
                    ) : (
                      <span className="board-free">Free for the rest of the day</span>
                    )}
                    {ghost ? (
                      <span className="board-drop" data-clash={ghost.clash ? true : undefined}>
                        {ghost.clash
                          ? `✕ Clashes with ${ghost.clash.title} ${shortClock(ghost.clash.start, timeZone)}–${shortClock(ghost.clash.end, timeZone)}`
                          : `✓ Free · drop ${ghost.block.title} here at ${shortTime(new Date(ghost.start).toISOString(), timeZone)}`}
                      </span>
                    ) : null}
                    {arriving.map((p) => {
                      const title = blockOf.get(p.eventId)?.title ?? 'A booking';
                      return (
                        <span className="board-drop" data-pending key={p.eventId} role="status">
                          ◷ {title} → {shortTime(new Date(p.start).toISOString(), timeZone)} ·{' '}
                          {p.phase === 'checking'
                            ? 'checking…'
                            : p.phase === 'publishing'
                              ? 'publishing…'
                              : 'not told yet'}
                        </span>
                      );
                    })}
                  </span>
                  {compact ? null : (
                    <span
                      className="board-line"
                      aria-hidden="true"
                      ref={trackRef(resource.resourceId)}
                      data-testid={`board-line-${resource.resourceId}`}
                    >
                      {resource.restrictions.map((r) => {
                        const pos = span(r.interval.start, r.interval.end, axis);
                        return pos ? (
                          <i
                            key={r.restrictionId}
                            className="board-block"
                            data-closed
                            style={{ left: `${pos.left}%`, width: `${pos.width}%` }}
                          />
                        ) : null;
                      })}
                      {state.day.map((e) => {
                        const pos = span(e.scheduledStart, e.scheduledEnd, axis);
                        if (!pos) return null;
                        const live = e === state.current;
                        const style = { left: `${pos.left}%`, width: `${pos.width}%` };
                        const block: TimelineBlock | undefined = blockOf.get(e.id);
                        if (
                          (drag?.active && drag.block.event?.id === e.id) ||
                          move?.pending.has(e.id)
                        ) {
                          return (
                            <i
                              key={e.id}
                              className="board-block"
                              data-was
                              title="was here"
                              style={style}
                            />
                          );
                        }
                        // Picked up on the row of its own space (a parent's row also draws its
                        // halves' bookings: those are moved from the half's row).
                        const canDrag =
                          !!block &&
                          e.resourceIds.includes(resource.resourceId) &&
                          draggable(block);
                        return (
                          <i
                            key={e.id}
                            className="board-block"
                            data-now={live || undefined}
                            data-ring={needsPerson.has(e.id) || undefined}
                            data-draggable={canDrag || undefined}
                            data-testid={`board-block-${e.id}`}
                            title={canDrag ? `${e.title}: drag to move` : e.title}
                            style={style}
                            onPointerDown={
                              canDrag
                                ? (ev) => onPointerDown(ev, block, 'move', resource.resourceId)
                                : undefined
                            }
                            onClick={() => {
                              if (consumeClick()) return;
                              onOpen(e);
                            }}
                          />
                        );
                      })}
                      {arriving.map((p) => {
                        const pos = span(
                          new Date(p.start).toISOString(),
                          new Date(p.end).toISOString(),
                          axis,
                        );
                        return pos ? (
                          <i
                            key={`p-${p.eventId}`}
                            className="board-block"
                            data-pending
                            data-phase={p.phase}
                            style={{ left: `${pos.left}%`, width: `${pos.width}%` }}
                          />
                        ) : null;
                      })}
                      {ghost
                        ? (() => {
                            const pos = span(
                              new Date(ghost.start).toISOString(),
                              new Date(ghost.end).toISOString(),
                              axis,
                            );
                            return pos ? (
                              <i
                                className="board-block"
                                data-ghost
                                data-clash={ghost.clash ? true : undefined}
                                style={{ left: `${pos.left}%`, width: `${pos.width}%` }}
                              />
                            ) : null;
                          })()
                        : null}
                      {nowPct !== null ? (
                        <i className="board-nowline" style={{ left: `${nowPct}%` }} />
                      ) : null}
                    </span>
                  )}
                  <span className="board-status" data-tone={status.tone}>
                    <span aria-hidden="true">{STATUS_GLYPHS[status.tone]}</span> {status.label}
                  </span>
                </li>
              );
            })}
          </ul>
          {compact && shown.length === 0 ? (
            // S 1d: the phone's board lists what is in use or needs a hand; say so when nothing is.
            <p className="board-quiet">All {rows.length} spaces are free and ready.</p>
          ) : null}
          {compact ? (
            <Link className="board-more" to="/schedule">
              Open schedule →
            </Link>
          ) : null}
          {drag?.active ? (
            <p className="visually-hidden" role="status">
              {drag.clash
                ? `Over a clash with ${drag.clash.title}`
                : `Drop at ${shortTime(new Date(drag.start).toISOString(), timeZone)} on ${nameOf(drag.resourceId)}`}
            </p>
          ) : null}
        </>
      )}
    </GlassCard>
  );
}
