import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';

/**
 * Facilities module: how a visitor reaches a space (migration 0976; SPK-UX-004, SPK-SCHED-008;
 * parent-app redesign M 1b "North Complex · Gate B" and Directions, M 1h "a 4 min walk").
 *
 * Recorded facts staff maintain, never estimates: the gates of a facility (a name and a map pin),
 * the gate a space is reached through, and walking minutes from a gate to a space or between two
 * spaces. A walk between two spaces is recorded once and reads the same both ways. A fact that is
 * not recorded is absent: no reader computes a distance.
 */
const GateName = z.string().trim().min(1).max(80);
const Latitude = z.number().min(-90).max(90);
const Longitude = z.number().min(-180).max(180);
/** Whole walking minutes, as staff walked it. */
export const WALK_MINUTES_MAX = 120;
const WalkMinutes = z.number().int().min(1).max(WALK_MINUTES_MAX);

export const FacilityGateSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    name: z.string(),
    /** The gate's map pin, WGS 84 decimal degrees. */
    latitude: z.number(),
    longitude: z.number(),
    revision: Revision,
  })
  .openapi('FacilityGate');
export type FacilityGate = z.infer<typeof FacilityGateSchema>;

export const WayfindingSpaceSchema = z
  .object({
    /** The space: a scheduling resource of the facility (a pitch, a court, a room). */
    resourceId: z.uuid(),
    name: z.string(),
    /** The gate the space is reached through; null while none is recorded. */
    gateId: z.uuid().nullable(),
    /** The revision of that record (send it to change or clear the gate); null without one. */
    gateRevision: Revision.nullable(),
  })
  .openapi('WayfindingSpace');
export type WayfindingSpace = z.infer<typeof WayfindingSpaceSchema>;

export const WalkTimeSchema = z
  .object({
    id: z.uuid(),
    facilityId: z.uuid(),
    /** Exactly one origin: a gate, or a space (the walk between two spaces is the same both ways). */
    fromGateId: z.uuid().nullable(),
    fromResourceId: z.uuid().nullable(),
    toResourceId: z.uuid(),
    minutes: z.number().int(),
    revision: Revision,
  })
  .openapi('WalkTime');
export type WalkTime = z.infer<typeof WalkTimeSchema>;

/**
 * `GET /v1/facilities/{id}/wayfinding`: everything recorded for one facility. Any signed-in
 * person of the organization reads it (place facts, no personal data); `availableActions` says
 * whether the reader may maintain it.
 */
export const FacilityWayfindingSchema = z
  .object({
    facilityId: z.uuid(),
    gates: z.array(FacilityGateSchema),
    /**
     * The spaces of the facility by name, each with its gate when one is recorded. A reader who
     * may maintain wayfinding gets every active space; anyone else only the spaces a gate or a
     * walk time is recorded for.
     */
    spaces: z.array(WayfindingSpaceSchema),
    walkTimes: z.array(WalkTimeSchema),
    availableActions: z.array(z.enum(['manage'])),
  })
  .openapi('FacilityWayfinding');
export type FacilityWayfinding = z.infer<typeof FacilityWayfindingSchema>;

export const CreateFacilityGateBody = withCommandMeta({
  facilityId: z.uuid(),
  name: GateName,
  latitude: Latitude,
  longitude: Longitude,
}).openapi('CreateFacilityGateRequest');
export type CreateFacilityGateInput = z.infer<typeof CreateFacilityGateBody>;

export const UpdateFacilityGateBody = withCommandMeta({
  name: GateName.optional(),
  latitude: Latitude.optional(),
  longitude: Longitude.optional(),
})
  .extend({ expectedRevision: Revision })
  .openapi('UpdateFacilityGateRequest');
export type UpdateFacilityGateInput = z.infer<typeof UpdateFacilityGateBody>;

/** Removing a gate also removes what was recorded through it (its spaces' links, its walk times). */
export const RemoveFacilityGateBody = withCommandMeta({})
  .extend({ expectedRevision: Revision })
  .openapi('RemoveFacilityGateRequest');
export type RemoveFacilityGateInput = z.infer<typeof RemoveFacilityGateBody>;

/**
 * `POST /v1/space-gates`: record, change or clear (`gateId: null`) the gate a space is reached
 * through. `expectedRevision` is required once a record exists.
 */
export const SetSpaceGateBody = withCommandMeta({
  facilityId: z.uuid(),
  resourceId: z.uuid(),
  gateId: z.uuid().nullable(),
}).openapi('SetSpaceGateRequest');
export type SetSpaceGateInput = z.infer<typeof SetSpaceGateBody>;

/**
 * `POST /v1/walk-times`: record, change or remove (`minutes: null`) the walking minutes from a gate
 * to a space, or between two spaces (either order). `expectedRevision` is required once a record
 * exists.
 */
export const SetWalkTimeBody = withCommandMeta({
  facilityId: z.uuid(),
  fromGateId: z.uuid().optional(),
  fromResourceId: z.uuid().optional(),
  toResourceId: z.uuid(),
  minutes: WalkMinutes.nullable(),
})
  .superRefine((body, ctx) => {
    if ((body.fromGateId === undefined) === (body.fromResourceId === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: ['fromGateId'],
        message: 'name exactly one origin: fromGateId or fromResourceId',
      });
    }
    if (body.fromResourceId !== undefined && body.fromResourceId === body.toResourceId) {
      ctx.addIssue({
        code: 'custom',
        path: ['toResourceId'],
        message: 'a walk time is between two different spaces',
      });
    }
  })
  .openapi('SetWalkTimeRequest');
export type SetWalkTimeInput = z.infer<typeof SetWalkTimeBody>;

/** The outcome of a set or clear: the record as it now stands, or null once removed. */
export const SpaceGateOutcomeSchema = z
  .object({ space: WayfindingSpaceSchema })
  .openapi('SpaceGateOutcome');
export type SpaceGateOutcome = z.infer<typeof SpaceGateOutcomeSchema>;
export const WalkTimeOutcomeSchema = z
  .object({ walkTime: WalkTimeSchema.nullable() })
  .openapi('WalkTimeOutcome');
export type WalkTimeOutcome = z.infer<typeof WalkTimeOutcomeSchema>;
export const GateRemovedSchema = z
  .object({
    gateId: z.uuid(),
    removedSpaceLinks: z.number().int(),
    removedWalkTimes: z.number().int(),
  })
  .openapi('FacilityGateRemoved');
export type GateRemoved = z.infer<typeof GateRemovedSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const TAG = 'Facilities';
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
  response: z.ZodType,
  options: { method?: 'post' | 'patch'; status?: 200 | 201; id?: boolean } = {},
) {
  openApiRegistry.registerPath({
    method: options.method ?? 'post',
    path,
    summary,
    tags: [TAG],
    request: {
      ...(options.id ? { params: IdParams } : {}),
      headers: idempotencyHeader,
      body: { content: { 'application/json': { schema: body } } },
    },
    responses: {
      [options.status ?? 200]: ok('Command outcome', response),
      400: err('Validation failed'),
      403: err('Access denied'),
      404: err('Not found or not visible'),
      409: err('Conflict (STALE_REVISION, IDEMPOTENCY_*)'),
    },
  });
}

openApiRegistry.registerPath({
  method: 'get',
  path: '/facilities/{id}/wayfinding',
  summary:
    'Gates, the gate each space is reached through and recorded walk times of a facility (SPK-UX-004)',
  tags: [TAG],
  request: { params: IdParams },
  responses: {
    200: ok('Result', FacilityWayfindingSchema),
    401: err('Authentication required'),
    404: err('Not found or not visible'),
  },
});
command(
  '/facility-gates',
  'Record a gate of a facility: a name and a map pin',
  CreateFacilityGateBody,
  FacilityGateSchema,
  { status: 201 },
);
command(
  '/facility-gates/{id}',
  'Rename a gate or move its map pin',
  UpdateFacilityGateBody,
  FacilityGateSchema,
  { method: 'patch', id: true },
);
command(
  '/facility-gates/{id}/remove',
  'Remove a gate and what was recorded through it',
  RemoveFacilityGateBody,
  GateRemovedSchema,
  { id: true },
);
command(
  '/space-gates',
  'Record, change or clear the gate a space is reached through',
  SetSpaceGateBody,
  SpaceGateOutcomeSchema,
);
command(
  '/walk-times',
  'Record, change or remove walking minutes from a gate to a space or between two spaces',
  SetWalkTimeBody,
  WalkTimeOutcomeSchema,
);
