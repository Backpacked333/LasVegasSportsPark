import { z } from '../zod';
import { withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';

/**
 * Contact log (proposed amendment PA-19 part 2, SPK-SUPPORT-004, DEC-122; handoff S 2c "Call
 * family", S 4c). A staff member notes that they contacted a person, or tried to: who, when, by
 * which channel, how it went and what it was about. Staff-only, append-only, with no free text:
 * the log says that a contact happened, never what was said. Behind the `contact_log` capability
 * switch (reads stay open).
 */

export const ContactChannelSchema = z
  .enum(['phone', 'text', 'email', 'in_person'])
  .openapi('ContactChannel');
export const ContactOutcomeSchema = z
  .enum(['reached', 'no_answer', 'left_message'])
  .openapi('ContactOutcome');
/** What a contact was about: a record of another module, by reference only. */
export const ContactSubjectTypeSchema = z
  .enum(['waitlist_offer', 'expected_arrival', 'enrollment', 'booking', 'support_case'])
  .openapi('ContactSubjectType');
export type ContactSubjectType = z.infer<typeof ContactSubjectTypeSchema>;

export const ContactSubjectSchema = z
  .object({ type: ContactSubjectTypeSchema, id: z.uuid() })
  .strict()
  .openapi('ContactSubject');

export const ContactLogEntrySchema = z
  .object({
    id: z.uuid(),
    /** The person staff contacted (or tried to). */
    personId: z.uuid(),
    channel: ContactChannelSchema,
    outcome: ContactOutcomeSchema.nullable(),
    subject: ContactSubjectSchema.nullable(),
    facilityId: z.uuid().nullable(),
    contactedAt: Instant,
    recordedByPersonId: z.uuid(),
    /** Whether the caller recorded it (only they, or a manager, may retract it). */
    mine: z.boolean(),
    /** Logged in error and taken back by a later row; kept and shown as such. */
    retractedAt: Instant.nullable(),
  })
  .openapi('ContactLogEntry');
export type ContactLogEntry = z.infer<typeof ContactLogEntrySchema>;

export const LogContactBody = withCommandMeta({
  personId: z.uuid(),
  channel: ContactChannelSchema.default('phone'),
  outcome: ContactOutcomeSchema.optional(),
  subject: ContactSubjectSchema.optional(),
  facilityId: z.uuid().optional(),
}).openapi('LogContactRequest');
export type LogContactInput = z.infer<typeof LogContactBody>;

export const RetractContactBody = withCommandMeta({})
  .extend({ reason: z.string().trim().min(1).max(500) })
  .openapi('RetractContactRequest');
export type RetractContactInput = z.infer<typeof RetractContactBody>;

const SubjectIds = z
  .string()
  .max(3700)
  .transform((value) => value.split(',').filter((part) => part.length > 0))
  .pipe(z.array(z.uuid()).min(1).max(100));

/** By person, or by the subjects of one type (the rows of a list), or both. */
export const ListContactLogQuery = z
  .object({
    personId: z.uuid().optional(),
    subjectType: ContactSubjectTypeSchema.optional(),
    /** Comma-separated ids of `subjectType` (at most 100). */
    subjectIds: SubjectIds.optional(),
    limit: z.coerce.number().int().min(1).max(200).default(100),
  })
  .refine((q) => q.personId !== undefined || q.subjectIds !== undefined, {
    message: 'Give personId, or subjectType with subjectIds.',
  })
  .refine((q) => (q.subjectType === undefined) === (q.subjectIds === undefined), {
    message: 'subjectType and subjectIds go together.',
  });
export type ListContactLogQuery = z.infer<typeof ListContactLogQuery>;

export const ContactLogListSchema = z
  .object({ items: z.array(ContactLogEntrySchema) })
  .openapi('ContactLogList');
export type ContactLogList = z.infer<typeof ContactLogListSchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------

const TAG = 'Support';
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
  path: '/contact-log',
  summary:
    'Staff contact log of a person, or of the records of one type (newest first; PA-19, SPK-SUPPORT-004)',
  tags: [TAG],
  request: {
    query: z.object({
      personId: z.uuid().optional(),
      subjectType: ContactSubjectTypeSchema.optional(),
      subjectIds: z.string().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
  },
  responses: {
    200: ok('Result', ContactLogListSchema),
    400: err('Validation failed'),
    403: err('Access denied'),
    404: err('Not found or not visible'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/contact-log',
  summary:
    'Note that staff contacted a person, or tried to (PA-19, SPK-SUPPORT-004; behind the contact_log switch)',
  tags: [TAG],
  request: {
    headers: idempotencyHeader,
    body: { content: { 'application/json': { schema: LogContactBody } } },
  },
  responses: {
    201: ok('Command outcome', ContactLogEntrySchema),
    400: err('Validation failed'),
    403: err('Access denied or capability switched off'),
    404: err('Not found or not visible'),
    409: err('Conflict (IDEMPOTENCY_*)'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/contact-log/{id}/retract',
  summary:
    'Take back a contact logged in error: a new row that names it, with the reason (PA-19, SPK-SUPPORT-004)',
  tags: [TAG],
  request: {
    params: IdParams,
    headers: idempotencyHeader,
    body: { content: { 'application/json': { schema: RetractContactBody } } },
  },
  responses: {
    200: ok('Command outcome', ContactLogEntrySchema),
    400: err('Validation failed'),
    403: err('Access denied or capability switched off'),
    404: err('Not found or not visible'),
    409: err('Conflict (IDEMPOTENCY_*)'),
  },
});
