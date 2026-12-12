import { z } from '../zod';
import { withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';
import { ActivityDetailSchema, ActivityRefSchema } from './entry';

/**
 * "Not coming" recorded by the desk (proposed amendment PA-19 part 3, SPK-ENTRY-009, DEC-123;
 * handoff S 2a "Still expected", S 2d). A family tells staff a participant will not come to a
 * session; staff note it with a coarse reason and who told them. It is an expectation, never an
 * attendance observation. Append-only: taking it back is a new row. Behind the
 * `expected_absence` capability switch (reads stay open).
 */

export const ExpectedAbsenceReasonSchema = z
  .enum(['illness', 'family', 'travel', 'transport', 'other'])
  .openapi('ExpectedAbsenceReason');
export const ExpectedAbsenceToldBySchema = z
  .enum(['guardian', 'participant', 'coach', 'other'])
  .openapi('ExpectedAbsenceToldBy');

export const ExpectedAbsenceSchema = z
  .object({
    id: z.uuid(),
    personId: z.uuid(),
    activity: ActivityDetailSchema,
    facilityId: z.uuid(),
    /** `not_coming` while it stands; `withdrawn` once a later row took it back. */
    status: z.enum(['not_coming', 'withdrawn']),
    reasonCode: ExpectedAbsenceReasonSchema,
    toldBy: ExpectedAbsenceToldBySchema,
    toldByPersonId: z.uuid().nullable(),
    recordedAt: Instant,
    recordedByPersonId: z.uuid(),
    withdrawnAt: Instant.nullable(),
  })
  .openapi('ExpectedAbsence');
export type ExpectedAbsence = z.infer<typeof ExpectedAbsenceSchema>;

/** No free text about the participant: the command's optional `reason` is not accepted here. */
export const RecordExpectedAbsenceBody = withCommandMeta({
  personId: z.uuid(),
  activity: ActivityRefSchema,
  reasonCode: ExpectedAbsenceReasonSchema,
  toldBy: ExpectedAbsenceToldBySchema,
  /** The guardian or coach who told staff, when they are on record. */
  toldByPersonId: z.uuid().optional(),
})
  .omit({ reason: true })
  .strict()
  .openapi('RecordExpectedAbsenceRequest');
export type RecordExpectedAbsenceInput = z.infer<typeof RecordExpectedAbsenceBody>;

export const WithdrawExpectedAbsenceBody = withCommandMeta({})
  .extend({ reason: z.string().trim().min(1).max(500) })
  .openapi('WithdrawExpectedAbsenceRequest');
export type WithdrawExpectedAbsenceInput = z.infer<typeof WithdrawExpectedAbsenceBody>;

export const ListExpectedAbsencesQuery = z.object({
  activityType: z.enum(['session', 'event']),
  activityId: z.uuid(),
  offeringId: z.uuid().optional(),
});
export type ListExpectedAbsencesQuery = z.infer<typeof ListExpectedAbsencesQuery>;

export const ExpectedAbsenceListSchema = z
  .object({ items: z.array(ExpectedAbsenceSchema) })
  .openapi('ExpectedAbsenceList');
export type ExpectedAbsenceList = z.infer<typeof ExpectedAbsenceListSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------

const TAG = 'Entry';
const IdParams = z.object({ id: z.uuid() });
const idempotencyHeader = z.object({ 'Idempotency-Key': z.string().min(8).max(128) });
const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/expected-absences',
  summary:
    'Who the desk was told is not coming to an activity, with the reason and who told staff (desk staff; PA-19, SPK-ENTRY-009)',
  tags: [TAG],
  request: { query: ListExpectedAbsencesQuery },
  responses: {
    200: ok('Result', ExpectedAbsenceListSchema),
    400: err('Validation failed'),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/expected-absences',
  summary:
    'Note that a participant is not coming to an activity, as told to the desk (PA-19, SPK-ENTRY-009; behind the expected_absence switch)',
  tags: [TAG],
  request: {
    headers: idempotencyHeader,
    body: { content: { 'application/json': { schema: RecordExpectedAbsenceBody } } },
  },
  responses: {
    201: ok('Command outcome', ExpectedAbsenceSchema),
    400: err('Validation failed'),
    403: err('Access denied or capability switched off'),
    404: err('Not found or not visible'),
    409: err('Conflict (RESOURCE_CONFLICT, IDEMPOTENCY_*)'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/expected-absences/{id}/withdraw',
  summary:
    'Take back a "not coming" note: the participant is coming after all; a new row with the reason (PA-19, SPK-ENTRY-009)',
  tags: [TAG],
  request: {
    params: IdParams,
    headers: idempotencyHeader,
    body: { content: { 'application/json': { schema: WithdrawExpectedAbsenceBody } } },
  },
  responses: {
    200: ok('Command outcome', ExpectedAbsenceSchema),
    400: err('Validation failed'),
    403: err('Access denied or capability switched off'),
    404: err('Not found or not visible'),
    409: err('Conflict (RESOURCE_CONFLICT, IDEMPOTENCY_*)'),
  },
});
