/**
 * The move control a surface hands to its drag engine (`useBlockDrag`), the same for the day
 * timeline and Today's field board (handoff S 3e; INTERACTIONS 1b rows 4 and 5, 1a row 4):
 * whether this viewer may move bookings (`useMoveAbility`), the moves waiting for Notify or Undo
 * (`useScheduleMove`), the refund note a shortened paid rental needs before it is proposed
 * (`RefundNoteDialog`), and the refusal said aloud and shown as a toast.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { useToast } from '../../ui/Toast';
import { RefundNoteDialog, needsRefundNote } from './RefundNoteDialog';
import type { MoveControl } from './useBlockDrag';
import { useMoveAbility, useScheduleMove, type MoveProposal } from './useScheduleMove';

export function useMoveControl(context: {
  facilityId: string;
  timeZone: string;
  spaceName: (id: string) => string;
  /** After a publication: show the latest schedule (the change is the viewer's own). */
  onPublished?: () => void;
  /** The screen's live region: a refused or cancelled drop is said aloud. */
  announce: (message: string) => void;
}): { control: MoveControl; dialog: ReactNode } {
  const toast = useToast();
  const ability = useMoveAbility(context.facilityId);
  const mover = useScheduleMove({
    facilityId: context.facilityId,
    timeZone: context.timeZone,
    spaceName: context.spaceName,
    onPublished: context.onPublished,
  });
  const [noteFor, setNoteFor] = useState<MoveProposal | null>(null);
  const { announce } = context;
  const { pending, propose } = mover;
  const control = useMemo<MoveControl>(
    () => ({
      ability,
      pending,
      onDrop: (proposal) => {
        if (needsRefundNote(proposal)) {
          setNoteFor(proposal);
          return;
        }
        void propose(proposal);
      },
      onRefused: (message) => {
        announce(message);
        toast.show({ tone: 'error', message });
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [ability.allowed, ability.reason, pending, propose, announce, toast],
  );
  const dialog = noteFor ? (
    <RefundNoteDialog
      proposal={noteFor}
      timeZone={context.timeZone}
      onCancel={() => setNoteFor(null)}
      onConfirm={(note) => {
        const p = { ...noteFor, note };
        setNoteFor(null);
        void propose(p);
      }}
    />
  ) : null;
  return { control, dialog };
}
