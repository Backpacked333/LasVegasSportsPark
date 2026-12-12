/**
 * Messages on their way (SPK-COMMS-010 **Proposed**, PA-12; handoff M 4d): a message the person
 * sends appears at once as "Sending", and as "Not sent" with Try again when the API did not take
 * it. There is no Undo: a message that was sent is delivered; the person withdraws it instead.
 *
 * Each message is one intent with its own idempotency key (§4.9): "Try again" repeats the same
 * key, so a message whose answer was lost is never delivered twice. When the conversation does not
 * exist yet, it is opened first (`POST /v1/message-threads`, which finds the existing one or
 * creates it) and the message follows.
 */
import type { ApiError, CommandIntentTracker, Schema } from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { keepsIntentAfterFailure } from '../../api/command-outcome';
import { useApi } from '../../providers/AppProviders';

export type OpenThreadRequest = Schema<'OpenMessageThreadRequest'>;
export type EventRef = Schema<'ThreadEventRef'>;

export interface Outgoing {
  localId: string;
  body: string;
  about: EventRef | null;
  replyToMessageId: string | null;
  state: 'sending' | 'failed';
  error: ApiError | null;
}

export interface OutgoingTarget {
  /** The conversation the message goes to, when it exists. */
  threadId: string | null;
  /** How to open it when it does not exist yet. */
  open: OpenThreadRequest | null;
}

/** The reads a delivered or withdrawn message changes. */
export const MESSAGE_READS: readonly (readonly unknown[])[] = [
  ['api', '/message-threads/{id}/messages'],
  ['api', '/message-threads/{id}'],
  ['api', '/message-contexts'],
  ['api', '/me/message-threads'],
];

/** Why a message was not sent, in the customer's words. */
export function notSentWords(error: ApiError | null): string {
  if (!error) return 'Not sent.';
  if (error.kind === 'network' || error.kind === 'timeout') {
    return 'Not sent. Check your connection and try again.';
  }
  switch (error.code) {
    case 'RATE_LIMITED':
      return 'Not sent: that is a lot of messages in a short time. Try again in a minute.';
    case 'CAPABILITY_DISABLED':
      return 'Not sent: messages with the coach are turned off right now.';
    case 'RESOURCE_CONFLICT':
      return 'Not sent: this conversation is closed to new messages.';
    case 'ACCESS_DENIED':
    case 'NOT_FOUND':
      return 'Not sent: this conversation is not available to you.';
    case 'VALIDATION_FAILED':
      return 'Not sent: the message is too long or empty.';
    default:
      return 'Not sent.';
  }
}

export function useOutgoing(target: OutgoingTarget) {
  const api = useApi();
  const queryClient = useQueryClient();
  const [items, setItems] = useState<Outgoing[]>([]);
  /** The conversation this hook opened, before the reads show it. */
  const [openedThreadId, setOpenedThreadId] = useState<string | null>(null);
  const trackers = useRef(new Map<string, CommandIntentTracker>());
  const openTracker = useRef(api.intentTracker());
  const counter = useRef(0);
  const latest = useRef(target);
  latest.current = target;
  const opened = useRef<string | null>(null);

  const deliver = useCallback(
    async (item: Outgoing) => {
      const tracker = trackers.current.get(item.localId) ?? api.intentTracker();
      trackers.current.set(item.localId, tracker);
      try {
        let threadId = latest.current.threadId ?? opened.current;
        if (!threadId) {
          const open = latest.current.open;
          if (!open) throw new Error('There is no conversation to write to.');
          try {
            const thread = await api.post('/message-threads', {
              body: open,
              intent: openTracker.current.current(open),
            });
            openTracker.current.complete();
            threadId = thread.id;
            opened.current = thread.id;
            setOpenedThreadId(thread.id);
          } catch (error) {
            openTracker.current.failed(error);
            throw error;
          }
        }
        const body = {
          body: item.body,
          ...(item.about ? { about: item.about } : {}),
          ...(item.replyToMessageId ? { replyToMessageId: item.replyToMessageId } : {}),
        };
        await api.post('/message-threads/{id}/messages', {
          path: { id: threadId },
          body,
          intent: tracker.current({ threadId, ...body }),
        });
        trackers.current.delete(item.localId);
        // The delivered message is read before its "Sending" copy leaves, so it never blinks.
        await Promise.all(
          MESSAGE_READS.map((queryKey) => queryClient.invalidateQueries({ queryKey })),
        );
        setItems((list) => list.filter((entry) => entry.localId !== item.localId));
      } catch (caught) {
        const error = (caught as ApiError).code ? (caught as ApiError) : null;
        // A definitive refusal ends the intent; an unknown outcome keeps the key for "Try again".
        if (!keepsIntentAfterFailure(caught)) tracker.complete();
        setItems((list) =>
          list.map((entry) =>
            entry.localId === item.localId ? { ...entry, state: 'failed', error } : entry,
          ),
        );
      }
    },
    [api, queryClient],
  );

  const send = useCallback(
    (body: string, extra: { about?: EventRef | null; replyToMessageId?: string | null } = {}) => {
      const text = body.trim();
      if (!text) return;
      counter.current += 1;
      const item: Outgoing = {
        localId: `outgoing-${counter.current}`,
        body: text,
        about: extra.about ?? null,
        replyToMessageId: extra.replyToMessageId ?? null,
        state: 'sending',
        error: null,
      };
      setItems((list) => [...list, item]);
      void deliver(item);
    },
    [deliver],
  );

  const retry = useCallback(
    (localId: string) => {
      const item = items.find((entry) => entry.localId === localId);
      if (!item || item.state !== 'failed') return;
      const again: Outgoing = { ...item, state: 'sending', error: null };
      setItems((list) => list.map((entry) => (entry.localId === localId ? again : entry)));
      void deliver(again);
    },
    [deliver, items],
  );

  const remove = useCallback((localId: string) => {
    trackers.current.delete(localId);
    setItems((list) => list.filter((entry) => entry.localId !== localId));
  }, []);

  return { items, send, retry, remove, openedThreadId };
}
