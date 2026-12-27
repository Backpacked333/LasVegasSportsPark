import { z } from '../zod';
import { withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';
import { IncidentSeveritySchema } from './competition-matches';

/**
 * Injuries as the people who look after the family need them (SPK-DISC-001, SPK-DISC-004,
 * SPK-COMMS-004, §4.14): the front desk and the reporter see who is hurt, when, how serious, the
 * safe summary and who phoned the family; never the restricted narrative, the evidence or anything
 * about another kind of incident.
 */
export const IncidentFamilyContactSchema = z
  .object({
    id: z.uuid(),
    /** Who was phoned, as the caller recorded it. */
    contactedName: z.string(),
    relationship: z.string().nullable(),
    /** Whether somebody picked up: only that means the family knows. */
    answered: z.boolean(),
    contactedAt: Instant,
    /** The member of staff who phoned; null when the name is not available. */
    phonedBy: z.string().nullable(),
  })
  .openapi('IncidentFamilyContact');
export type IncidentFamilyContact = z.infer<typeof IncidentFamilyContactSchema>;

export const InjuryNoticeSchema = z
  .object({
    incidentId: z.uuid(),
    personId: z.uuid(),
    /** A child by given name and initial at most, as other staff lists name them. */
    personDisplayName: z.string().nullable(),
    occurredAt: Instant,
    severity: IncidentSeveritySchema,
    summary: z.string(),
    /** The program session, or the match, it happened in. */
    sessionId: z.uuid().nullable(),
    fixtureId: z.uuid().nullable(),
    facilityId: z.uuid().nullable(),
    reportedByName: z.string().nullable(),
    /** When somebody of the family first answered the phone; null: nobody has been reached yet. */
    familyReachedAt: Instant.nullable(),
    familyContacts: z.array(IncidentFamilyContactSchema),
  })
  .openapi('InjuryNotice');
export type InjuryNotice = z.infer<typeof InjuryNoticeSchema>;

export const ListInjuryNoticesQuery = z.object({
  facilityId: z.uuid(),
  /** How many days back, today included. */
  days: z.coerce.number().int().min(1).max(31).default(7),
});
export type ListInjuryNoticesQuery = z.infer<typeof ListInjuryNoticesQuery>;

export const InjuryNoticeListSchema = z
  .object({ items: z.array(InjuryNoticeSchema) })
  .openapi('InjuryNoticeList');
export type InjuryNoticeList = z.infer<typeof InjuryNoticeListSchema>;

export const RecordFamilyContactBody = withCommandMeta({
  contactedName: z.string().trim().min(1).max(120),
  relationship: z.string().trim().min(1).max(60).optional(),
  answered: z.boolean(),
  /** When the call was made; now when left out, never ahead. */
  contactedAt: Instant.optional(),
}).openapi('RecordFamilyContactRequest');
export type RecordFamilyContactInput = z.infer<typeof RecordFamilyContactBody>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const TAG = 'Competition';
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
  path: '/injury-notices',
  tags: [TAG],
  summary:
    'Reported injuries of a facility for the front desk: who, when, how serious and who phoned the family; never the narrative (SPK-DISC-001, SPK-DISC-004)',
  request: { query: ListInjuryNoticesQuery },
  responses: {
    200: ok('The reported injuries, newest first', InjuryNoticeListSchema),
    403: err('Access denied'),
  },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/injury-notices/{id}',
  tags: [TAG],
  summary:
    'One reported injury in the same limited form, for the front desk or its reporter (SPK-DISC-001, SPK-DISC-004)',
  request: { params: IdParams },
  responses: {
    200: ok('The reported injury', InjuryNoticeSchema),
    404: err('Not found or not visible'),
  },
});
openApiRegistry.registerPath({
  method: 'post',
  path: '/incidents/{id}/family-contact',
  tags: [TAG],
  summary:
    'Record a phone call to the family of a hurt person: who phoned, whom, when and whether somebody answered (append-only; SPK-DISC-001, §4.14)',
  request: {
    params: IdParams,
    headers: z.object({ 'Idempotency-Key': z.string().min(8).max(128) }),
    body: { content: { 'application/json': { schema: RecordFamilyContactBody } } },
  },
  responses: {
    201: ok('Recorded; the injury as it now stands', InjuryNoticeSchema),
    400: err('Validation failed'),
    404: err('Not found or not visible'),
  },
});
