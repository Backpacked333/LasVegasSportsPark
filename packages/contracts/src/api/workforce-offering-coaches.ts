import { z } from '../zod';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';

/**
 * The coaches of an activity as a customer may read them (parent-app redesign M 3d "Coach Ana
 * Ruiz · Coaches Maya's team"; SPK-STAFF-002, §4.10, §4.14).
 *
 * A recorded fact, no new rule: the people whose coach assignment to a session of the offering is
 * accepted or completed (SPK-STAFF-002: proposed and offered never count), for sessions that are
 * not cancelled, of an offering in a published state. Name only: no person id, no contact detail,
 * no qualification, no fee. An offering the reader may not see is protected NOT_FOUND, as the
 * offering itself; an offering staff can see but that is not published lists nobody.
 *
 * `coachesTeamsOf` names, for the reader's own people only (the reader and those they hold `view`
 * over), the teams this coach leads (captain or co-captain of the team entry) on whose roster the
 * person plays: "coaches Maya's team" is said only from it.
 */
export const OfferingCoachSchema = z
  .object({
    /** The coach's name as the facility shows it to families. */
    displayName: z.string(),
    /** How many of the offering's sessions (not cancelled) this coach is assigned to. */
    sessionCount: z.number().int(),
    coachesTeamsOf: z.array(
      z.object({
        /** One of the reader's own people (the reader, or a person they hold `view` over). */
        personId: z.uuid(),
        teamName: z.string(),
      }),
    ),
  })
  .openapi('OfferingCoach');
export type OfferingCoach = z.infer<typeof OfferingCoachSchema>;

export const OfferingCoachesSchema = z
  .object({
    offeringId: z.uuid(),
    /** Most sessions first, then by name. Empty when no coach has accepted yet. */
    coaches: z.array(OfferingCoachSchema),
  })
  .openapi('OfferingCoaches');
export type OfferingCoaches = z.infer<typeof OfferingCoachesSchema>;

const err = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});

openApiRegistry.registerPath({
  method: 'get',
  path: '/offerings/{id}/coaches',
  summary:
    'The coaches assigned to the published sessions of a published offering, by name only (SPK-STAFF-002, §4.14)',
  tags: ['Workforce'],
  request: { params: z.object({ id: z.uuid() }) },
  responses: {
    200: {
      description: 'Result',
      content: { 'application/json': { schema: OfferingCoachesSchema } },
    },
    401: err('Authentication required'),
    404: err('Not found or not visible'),
  },
});
