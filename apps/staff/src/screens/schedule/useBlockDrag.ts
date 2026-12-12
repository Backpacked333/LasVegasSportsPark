/**
 * Picking a booking up and dropping it on another time or space (handoff S 3e; INTERACTIONS 1b
 * rows 4 and 5, 1a row 4; SPK-SCHED-005, SPK-UX-009). One engine for every surface that draws
 * bookings on a time axis: the day timeline (`ResourceTimeline`) and Today's field board
 * (`FieldBoard`). The surface registers one track element per space (`trackRef`) and says where a
 * press started (`onPointerDown`); the engine follows the pointer, snaps to 15-minute steps, names
 * what the block would hit on the data loaded (`clashAt`: bookings, closures, shared space, slot
 * holds) and hands a free drop to the move control (`useScheduleMove`: draft, the API's validation,
 * then Notify or Undo). A drop on a clash snaps back and says why; Escape cancels.
 *
 * - Pointer: press and move. Touch and pen: long-press, then move (a swipe still scrolls).
 * - Only a published event that has not ended, with no move already waiting, can be picked up,
 *   and only by a viewer the move control allows.
 * - The drag is a shortcut, never the only way: each surface keeps a keyboard path to the same
 *   move (the detail rail's and the session drawer's "Move" form).
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import type { Schema } from '@sportspark/api-client';
import {
  STEP_MS,
  clashAt,
  shortClock,
  snap,
  type Clash,
  type HeldSlot,
  type TimelineBlock,
} from './schedule-model';
import type { MoveAbility, MoveProposal, PendingMove } from './useScheduleMove';

type Resource = Schema<'Resource'>;
type Closure = Schema<'Closure'>;

export interface DragState {
  block: TimelineBlock;
  mode: 'move' | 'resize-start' | 'resize-end';
  pointerId: number;
  /** Where the pointer grabbed the block, as time from its start. */
  grab: number;
  start: number;
  end: number;
  resourceId: string;
  clash: Clash | null;
  active: boolean;
}

export interface MoveControl {
  ability: MoveAbility;
  pending: ReadonlyMap<string, PendingMove>;
  /** A valid drop (the screen may ask for a refund note before proposing). */
  onDrop: (proposal: MoveProposal) => void;
  /** Said aloud when a drop is refused or cancelled. */
  onRefused: (message: string) => void;
}

export interface BlockDragOptions {
  blocks: readonly TimelineBlock[];
  closures: readonly Closure[];
  resources: readonly Resource[];
  heldSlots: readonly HeldSlot[];
  /** The time axis every registered track spans, edge to edge. */
  window: { start: number; end: number };
  timezone: string;
  nowAt: number;
  move: MoveControl | undefined;
}

const LONG_PRESS_MS = 400;
const DRAG_SLOP = 6;

export function useBlockDrag({
  blocks,
  closures,
  resources,
  heldSlots,
  window: win,
  timezone: tz,
  nowAt,
  move,
}: BlockDragOptions) {
  const width = win.end - win.start;
  const tracks = useRef(new Map<string, HTMLElement>());
  const [drag, setDrag] = useState<DragState | null>(null);
  const dragRef = useRef<DragState | null>(null);
  dragRef.current = drag;
  const pressTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const press = useRef<{ x: number; y: number; dragged: boolean } | null>(null);
  const suppressClick = useRef(false);

  /** The ref of a space's track: the element whose width is the whole time axis. */
  const trackRef = (resourceId: string) => (el: HTMLElement | null) => {
    if (el) tracks.current.set(resourceId, el);
    else tracks.current.delete(resourceId);
  };

  const timeAt = (clientX: number, resourceId: string): number | null => {
    const track = tracks.current.get(resourceId);
    if (!track) return null;
    const rect = track.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return win.start + ((clientX - rect.left) / rect.width) * width;
  };
  const rowAt = (clientY: number): string | null => {
    for (const [id, el] of tracks.current) {
      const rect = el.getBoundingClientRect();
      if (clientY >= rect.top && clientY < rect.bottom) return id;
    }
    return null;
  };

  const evaluate = (d: DragState, clientX: number, clientY: number): DragState => {
    const resourceId = d.mode === 'move' ? (rowAt(clientY) ?? d.resourceId) : d.resourceId;
    const at = timeAt(clientX, resourceId);
    if (at === null) return d;
    const length = d.block.end - d.block.start;
    let start: number;
    let end: number;
    if (d.mode === 'move') {
      start = snap(at - d.grab);
      end = start + length;
    } else if (d.mode === 'resize-end') {
      end = Math.max(d.block.start + STEP_MS, snap(at));
      start = d.block.start;
    } else {
      start = Math.min(d.block.end - STEP_MS, snap(at));
      end = d.block.end;
    }
    const resourceIds =
      d.mode === 'move' && resourceId !== d.block.resourceIds[0]
        ? [resourceId]
        : [...d.block.resourceIds];
    const clash = clashAt(
      d.block,
      { start, end, resourceIds },
      blocks,
      closures,
      resources,
      heldSlots,
    );
    return { ...d, start, end, resourceId, clash };
  };

  const cancelDrag = useCallback(
    (message?: string) => {
      if (pressTimer.current) clearTimeout(pressTimer.current);
      pressTimer.current = null;
      press.current = null;
      setDrag(null);
      if (message) move?.onRefused(message);
    },
    [move],
  );

  useEffect(() => {
    if (!drag?.active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        cancelDrag('Move cancelled.');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drag?.active, cancelDrag]);

  const draggable = (block: TimelineBlock): boolean =>
    !!move?.ability.allowed &&
    block.type === 'event' &&
    block.event?.status === 'published' &&
    block.end > nowAt &&
    !move.pending.has(block.event.id);

  /**
   * A press on a block (`move`) or on one of its edges (`resize-start`, `resize-end`).
   * `fromResourceId` is the space whose track the press is on, when the block is drawn on more
   * than one; the block's first space otherwise.
   */
  const onPointerDown = (
    e: ReactPointerEvent<HTMLElement>,
    block: TimelineBlock,
    mode: DragState['mode'],
    fromResourceId?: string,
  ) => {
    if (!draggable(block) || e.button > 0) return;
    if (mode !== 'move') e.stopPropagation();
    const resourceId = fromResourceId ?? block.resourceIds[0] ?? '';
    const at = timeAt(e.clientX, resourceId) ?? block.start;
    const state: DragState = {
      block,
      mode,
      pointerId: e.pointerId,
      grab: at - block.start,
      start: block.start,
      end: block.end,
      resourceId,
      clash: null,
      active: false,
    };
    press.current = { x: e.clientX, y: e.clientY, dragged: false };
    const activate = () => {
      pressTimer.current = null;
      setDrag((d) => (d ? { ...d, active: true } : { ...state, active: true }));
    };
    setDrag(state);
    // Touch and pen pick a block up with a long press, so a swipe still scrolls the grid.
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      pressTimer.current = setTimeout(activate, LONG_PRESS_MS);
    } else if (mode !== 'move') {
      activate();
    }
  };

  // Moves and the drop are followed on the window while a block is pressed: the block's own
  // element is replaced by its "was here" mark once the drag starts.
  const onMove = useRef<(e: PointerEvent) => void>(() => undefined);
  const onUp = useRef<(e: PointerEvent) => void>(() => undefined);
  onMove.current = (e) => {
    const d = dragRef.current;
    const p = press.current;
    if (!d || !p || e.pointerId !== d.pointerId) return;
    const moved = Math.hypot(e.clientX - p.x, e.clientY - p.y);
    if (!d.active) {
      if (pressTimer.current) {
        // A touch that moves before the long press is a scroll: let it go.
        if (moved > DRAG_SLOP) cancelDrag();
        return;
      }
      if (moved <= DRAG_SLOP) return;
    }
    p.dragged = true;
    if (e.cancelable) e.preventDefault();
    setDrag(evaluate({ ...d, active: true }, e.clientX, e.clientY));
  };
  onUp.current = (e) => {
    const d = dragRef.current;
    if (pressTimer.current) clearTimeout(pressTimer.current);
    pressTimer.current = null;
    if (!d || e.pointerId !== d.pointerId) return;
    const dragged = press.current?.dragged ?? false;
    press.current = null;
    setDrag(null);
    if (!d.active || !dragged) return;
    // The click that follows a drop is not a selection.
    suppressClick.current = true;
    setTimeout(() => {
      suppressClick.current = false;
    }, 0);
    const final = evaluate(d, e.clientX, e.clientY);
    const unchanged =
      final.start === final.block.start &&
      final.end === final.block.end &&
      (final.mode !== 'move' || final.block.resourceIds.includes(final.resourceId));
    if (unchanged) return;
    if (final.clash) {
      move?.onRefused(
        `Not moved: it clashes with ${final.clash.title} ${shortClock(final.clash.start, tz)}–${shortClock(final.clash.end, tz)}.`,
      );
      return;
    }
    move?.onDrop({
      block: final.block,
      start: final.start,
      end: final.end,
      resourceIds:
        final.mode === 'move' && !final.block.resourceIds.includes(final.resourceId)
          ? [final.resourceId]
          : [...final.block.resourceIds],
      mode: final.mode === 'move' ? 'move' : 'resize',
    });
  };
  const pressed = drag !== null;
  useEffect(() => {
    if (!pressed) return;
    const follow = (e: PointerEvent) => onMove.current(e);
    const drop = (e: PointerEvent) => onUp.current(e);
    const cancel = () => cancelDrag();
    window.addEventListener('pointermove', follow, { passive: false });
    window.addEventListener('pointerup', drop);
    window.addEventListener('pointercancel', cancel);
    return () => {
      window.removeEventListener('pointermove', follow);
      window.removeEventListener('pointerup', drop);
      window.removeEventListener('pointercancel', cancel);
    };
  }, [pressed, cancelDrag]);

  /** True once, right after a drop: the click that follows it is not a selection. */
  const consumeClick = (): boolean => {
    if (!suppressClick.current) return false;
    suppressClick.current = false;
    return true;
  };

  return { drag, trackRef, timeAt, draggable, onPointerDown, consumeClick };
}
