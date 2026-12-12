import { defineStateMachine } from '@sportspark/contracts';
import type {
  ClosureStatus,
  EventStatus,
  ScheduleDraftStatus,
  SlotHoldStatus,
} from '@sportspark/db';

/**
 * Scheduling lifecycles (§4.6 "each command must define allowed source state"). The database check
 * constraints in migration 0300 list exactly these states.
 */

export type EventEvent = 'publish' | 'cancel';
export const EventMachine = defineStateMachine<EventStatus, EventEvent>({
  name: 'Event',
  initial: 'draft',
  states: ['draft', 'published', 'canceled'],
  terminal: ['canceled'],
  transitions: {
    draft: { publish: 'published', cancel: 'canceled' },
    published: { cancel: 'canceled' },
    canceled: {},
  },
});

export type ClosureEvent = 'apply' | 'withdraw' | 'lift';
export const ClosureMachine = defineStateMachine<ClosureStatus, ClosureEvent>({
  name: 'Closure',
  initial: 'pending',
  states: ['pending', 'active', 'lifted', 'withdrawn'],
  terminal: ['lifted', 'withdrawn'],
  transitions: {
    pending: { apply: 'active', withdraw: 'withdrawn' },
    active: { lift: 'lifted' },
    lifted: {},
    withdrawn: {},
  },
});

export type ScheduleDraftEvent = 'edit' | 'validate' | 'publish' | 'commit' | 'fail' | 'discard';
export const ScheduleDraftMachine = defineStateMachine<ScheduleDraftStatus, ScheduleDraftEvent>({
  name: 'ScheduleDraft',
  initial: 'editing',
  states: ['editing', 'validated', 'publishing', 'published', 'failed', 'discarded'],
  terminal: ['published', 'discarded'],
  transitions: {
    editing: {
      edit: 'editing',
      validate: 'validated',
      publish: 'publishing',
      fail: 'failed',
      discard: 'discarded',
    },
    validated: {
      edit: 'editing',
      validate: 'validated',
      publish: 'publishing',
      fail: 'failed',
      discard: 'discarded',
    },
    publishing: { commit: 'published', fail: 'failed' },
    failed: {
      edit: 'editing',
      validate: 'validated',
      publish: 'publishing',
      fail: 'failed',
      discard: 'discarded',
    },
    published: {},
    discarded: {},
  },
});

/**
 * SPK-SCHED-011 (proposed amendment PA-18; migration 0310 lists the same states): a slot hold is
 * `active` until it is released by a person, expires by itself or is consumed by the booking
 * created from it. Keeping it (`extend`) leaves it active with a later expiry.
 */
export type SlotHoldEvent = 'extend' | 'release' | 'expire' | 'consume';
export const SlotHoldMachine = defineStateMachine<SlotHoldStatus, SlotHoldEvent>({
  name: 'SlotHold',
  initial: 'active',
  states: ['active', 'released', 'expired', 'consumed'],
  terminal: ['released', 'expired', 'consumed'],
  transitions: {
    active: { extend: 'active', release: 'released', expire: 'expired', consume: 'consumed' },
    released: {},
    expired: {},
    consumed: {},
  },
});
