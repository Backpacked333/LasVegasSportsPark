import { z } from '../zod';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';

/**
 * What the message about an injury did (SPK-COMMS-004, §4.5 "actual delivery states"), for the
 * person who reported it and the staff who follow it up. Only the ways that were really tried are
 * listed, each with how many adults it was tried for and how far it got; no name or address.
 * `opened` is the only proof that somebody of the family has seen it.
 */
export const IncidentNoticeChannelSchema = z.object({
  channel: z.enum(['in_app', 'push', 'email', 'sms']),
  /** Adults this way was tried for. */
  tried: z.number().int(),
  /** Still on its way. */
  waiting: z.number().int(),
  /** Handed over: accepted by the carrier, or in the app's inbox. */
  arrived: z.number().int(),
  opened: z.number().int(),
  failed: z.number().int(),
});

export const IncidentFamilyNoticeSchema = z
  .object({
    incidentId: z.uuid(),
    /**
     * `none`: no message went to anybody. `preparing`: it is being written or sent. `sent`: the
     * channels say how far it got.
     */
    state: z.enum(['none', 'preparing', 'sent']),
    /** Adults who may hear about the injured person. */
    adults: z.number().int(),
    channels: z.array(IncidentNoticeChannelSchema),
    /** Whether anybody has opened the message. Until then the family is phoned. */
    opened: z.boolean(),
    readAt: Instant,
  })
  .openapi('IncidentFamilyNotice');
export type IncidentFamilyNotice = z.infer<typeof IncidentFamilyNoticeSchema>;

const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});
openApiRegistry.registerPath({
  method: 'get',
  path: '/incidents/{id}/family-notice',
  summary:
    'How far the message about an injury got, by the channels actually tried, for its reporter and the staff who follow it up (SPK-COMMS-004, SPK-DISC-001)',
  tags: ['Communications'],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description: 'The state of the message to the family',
      content: { 'application/json': { schema: IncidentFamilyNoticeSchema } },
    },
    404: err('Not found or not visible'),
  },
});
