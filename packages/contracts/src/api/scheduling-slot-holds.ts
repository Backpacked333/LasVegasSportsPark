import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';

/**
 * Scheduling module: slot holds kept by the server (SPK-SCHED-011, proposed amendment PA-18,
 * DEC-120; capability `slot_holds`; migration 0310; staff screens S 2b "Hold" and S 5a).
 *
 * A hold is a staff member's short claim on one space and time range while a booking is taken. It
 * is refused when it overlaps a booking, an event, a closure or another live hold; while it is
 * live nobody else can book the range; it ends by itself at `expiresAt`, when its holder releases
 * it, or when a booking is created from it. How long a hold lasts and how often it can be kept
 * are policy values (`SchedulingPolicy.slotHold`, proposed defaults), reported on every read so a
 * client never assumes them.
 */
export const SLOT_HOLD_PURPOSE_MAX = 120;

export const SlotHoldStatus = z.enum(['active', 'released', 'expired', 'consumed']);
export type SlotHoldStatus = z.infer<typeof SlotHoldStatus>;

export const SlotHoldSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    /** The held space (a scheduling resource of the facility). */
    resourceId: z.uuid(),
    start: Instant,
    end: Instant,
    /** What the hold is for, in the staff member's words. */
    purpose: z.string(),
    heldByPersonId: z.uuid(),
    /** Whether the reader placed the hold. */
    mine: z.boolean(),
    placedAt: Instant,
    expiresAt: Instant,
    /**
     * `active` until it ends. A read never reports `active` past `expiresAt`: a hold whose time
     * has passed reads as `expired` even before the expiry job has recorded it.
     */
    status: SlotHoldStatus,
    endedAt: Instant.nullable(),
    /** How many times the hold was kept, and how many more the policy allows. */
    extensions: z.number().int().min(0),
    extensionsRemaining: z.number().int().min(0),
    /** Seconds before `expiresAt` from which a client should warn (policy, DEC-120). */
    warnSeconds: z.number().int().min(0),
    /** The record that took the slot once the hold was consumed (a booking). */
    consumedBy: z.object({ type: z.string(), id: z.uuid() }).nullable(),
    revision: Revision,
  })
  .openapi('SlotHold');
export type SlotHold = z.infer<typeof SlotHoldSchema>;

export const CreateSlotHoldBody = withCommandMeta({
  facilityId: z.uuid(),
  resourceId: z.uuid(),
  start: Instant,
  end: Instant,
  purpose: z.string().trim().min(1).max(SLOT_HOLD_PURPOSE_MAX),
})
  .refine((v) => new Date(v.start).getTime() < new Date(v.end).getTime(), {
    message: 'start must be before end',
    path: ['end'],
  })
  .openapi('CreateSlotHoldRequest');
export type CreateSlotHoldInput = z.infer<typeof CreateSlotHoldBody>;

/** "Keep holding": a new expiry from now, as often as the policy allows. */
export const ExtendSlotHoldBody = withCommandMeta({}).openapi('ExtendSlotHoldRequest');
export type ExtendSlotHoldInput = z.infer<typeof ExtendSlotHoldBody>;

export const ReleaseSlotHoldBody = withCommandMeta({}).openapi('ReleaseSlotHoldRequest');
export type ReleaseSlotHoldInput = z.infer<typeof ReleaseSlotHoldBody>;

export const ListSlotHoldsQuery = z
  .object({
    facilityId: z.uuid(),
    /** The window whose live holds are read; at most 31 days. */
    start: Instant,
    end: Instant,
  })
  .refine((v) => new Date(v.start).getTime() < new Date(v.end).getTime(), {
    message: 'start must be before end',
    path: ['end'],
  })
  .refine(
    (v) => new Date(v.end).getTime() - new Date(v.start).getTime() <= 31 * 24 * 60 * 60 * 1000,
    { message: 'the window may span at most 31 days', path: ['end'] },
  );
export type ListSlotHoldsQuery = z.infer<typeof ListSlotHoldsQuery>;

export const SlotHoldListSchema = z
  .object({
    /** Live holds overlapping the window, earliest first. */
    items: z.array(SlotHoldSchema),
    /** The policy a new hold would get, so the screen can say "15 minutes" truthfully. */
    policy: z.object({
      minutes: z.number().int().min(1),
      extensionMinutes: z.number().int().min(1),
      maxExtensions: z.number().int().min(0),
      warnSeconds: z.number().int().min(0),
    }),
  })
  .openapi('SlotHoldList');
export type SlotHoldList = z.infer<typeof SlotHoldListSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const TAG = 'Scheduling';
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const idempotencyHeader = z.object({ 'Idempotency-Key': z.string().min(8).max(128) });

function command(
  path: string,
  summary: string,
  body: z.ZodType,
  options: { status?: 200 | 201; id?: boolean } = {},
) {
  openApiRegistry.registerPath({
    method: 'post',
    path,
    summary,
    tags: [TAG],
    request: {
      ...(options.id ? { params: IdParams } : {}),
      headers: idempotencyHeader,
      body: { content: { 'application/json': { schema: body } } },
    },
    responses: {
      [options.status ?? 200]: ok('Command outcome', SlotHoldSchema),
      400: err('Validation failed'),
      403: err('Access denied (or the capability is turned off)'),
      404: err('Not found or not visible'),
      409: err('Conflict (RESOURCE_CONFLICT, INVALID_TRANSITION, STALE_REVISION, IDEMPOTENCY_*)'),
    },
  });
}

openApiRegistry.registerPath({
  method: 'get',
  path: '/slot-holds',
  summary: 'Live slot holds of a facility in a window, with the hold policy (SPK-SCHED-011)',
  tags: [TAG],
  request: { query: ListSlotHoldsQuery },
  responses: {
    200: ok('Result', SlotHoldListSchema),
    400: err('Validation failed'),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/slot-holds/{id}',
  summary: 'Read a slot hold in any state (SPK-SCHED-011)',
  tags: [TAG],
  request: { params: IdParams },
  responses: {
    200: ok('Result', SlotHoldSchema),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
command(
  '/slot-holds',
  'Hold a space and time range while a booking is taken; refused when it overlaps a booking, an event, a closure or another live hold (SPK-SCHED-011)',
  CreateSlotHoldBody,
  { status: 201 },
);
command(
  '/slot-holds/{id}/extend',
  'Keep holding: a new expiry from now, as often as the policy allows (SPK-SCHED-011)',
  ExtendSlotHoldBody,
  { id: true },
);
command(
  '/slot-holds/{id}/release',
  'Release a slot hold; the range is free at once (SPK-SCHED-011)',
  ReleaseSlotHoldBody,
  { id: true },
);
