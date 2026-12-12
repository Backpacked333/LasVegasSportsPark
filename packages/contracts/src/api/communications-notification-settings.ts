/**
 * Notice topics, a mute per participant and quiet hours (SPK-COMMS-011, **Proposed** amendment
 * PA-20; capability `notification_topics`, DEC-124; redesign handoff M 4c "Notification
 * settings").
 *
 * SPK-COMMS-007 keeps one switch per channel and category. This groups notices by what they are
 * about, as a parent thinks of them:
 * - `changes` (a moved or canceled activity) is locked on: nobody switches it off, mutes it or
 *   holds it.
 * - `reminders`, `coach_requests` and `results` are switched per person.
 * - `new_programs` is the promotional category of SPK-COMMS-007: the same fact, read and written
 *   through this surface too, never a second switch.
 * - A person mutes the notices about one participant they receive notices for; a mute covers the
 *   topics a person may switch, never `changes` and never a notice outside every topic (a payment
 *   that needs attention, an injury report, a place offered with a deadline).
 * - Quiet hours are a window on the clock of a facility (SPK-SCHED-008). A notice of a topic a
 *   person may switch is held on push, email and text until the window ends, then sent.
 *
 * None of this touches the in-app notice of an operational notice: it is always written, so the
 * inbox stays complete (SPK-COMMS-007). Which channels exist is DEC-020 and DEC-062.
 */
import { z } from '../zod';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { Instant } from '../time';
import { CommunicationsRequestText, NotificationKindSchema } from './communications';
import { LocalTime } from './scheduling';

const { withRequestMeta } = CommunicationsRequestText;
const TAG = 'Communications';

export const NotificationTopicSchema = z
  .enum(['changes', 'reminders', 'coach_requests', 'results', 'new_programs'])
  .openapi('NotificationTopic');
export type NotificationTopicValue = z.infer<typeof NotificationTopicSchema>;

/** The topics a person may switch (everything but `changes`). */
export const SwitchableNotificationTopicSchema = z
  .enum(['reminders', 'coach_requests', 'results', 'new_programs'])
  .openapi('SwitchableNotificationTopic');
export type SwitchableNotificationTopicValue = z.infer<typeof SwitchableNotificationTopicSchema>;

export const NotificationTopicSettingSchema = z
  .object({
    topic: NotificationTopicSchema,
    enabled: z.boolean(),
    /** True for `changes`: it cannot be switched off, muted or held. */
    locked: z.boolean(),
    /** The kinds of notice the organization's policy puts under this topic. */
    kinds: z.array(NotificationKindSchema),
    /** Null while the value is the default rather than a stored choice. */
    updatedAt: Instant.nullable(),
  })
  .openapi('NotificationTopicSetting');
export type NotificationTopicSetting = z.infer<typeof NotificationTopicSettingSchema>;

export const NotificationParticipantSettingSchema = z
  .object({
    /** A participant the account receives notices for. */
    personId: z.uuid(),
    muted: z.boolean(),
    /** False when the account no longer receives notices for the person: only un-muting is left. */
    canMute: z.boolean(),
    updatedAt: Instant.nullable(),
  })
  .openapi('NotificationParticipantSetting');
export type NotificationParticipantSetting = z.infer<typeof NotificationParticipantSettingSchema>;

/** A quiet-hours time: 'HH:MM' on the facility's clock, never 24:00. */
const QuietTime = LocalTime.refine((value) => value !== '24:00', {
  message: 'Quiet hours start and end between 00:00 and 23:59.',
});

export const NotificationQuietHoursSchema = z
  .object({
    enabled: z.boolean(),
    /** 'HH:MM' on the facility's clock; a window may cross midnight. */
    start: LocalTime,
    end: LocalTime,
    /** The facility whose clock the hours are on; null until the person saves quiet hours. */
    facilityId: z.uuid().nullable(),
    timezone: z.string().nullable(),
    /** False while these are the organization's defaults rather than the person's choice. */
    stored: z.boolean(),
    updatedAt: Instant.nullable(),
  })
  .openapi('NotificationQuietHours');
export type NotificationQuietHours = z.infer<typeof NotificationQuietHoursSchema>;

export const NotificationSettingsSchema = z
  .object({
    personId: z.uuid(),
    topics: z.array(NotificationTopicSettingSchema),
    participants: z.array(NotificationParticipantSettingSchema),
    quietHours: NotificationQuietHoursSchema,
  })
  .openapi('NotificationSettings', {
    description:
      "What a person chose about the notices they get: topics, muted participants and quiet hours. Changes and cancellations are always on. Delivery follows these only while the organization's `notification_topics` capability is on.",
  });
export type NotificationSettings = z.infer<typeof NotificationSettingsSchema>;

export const UpdateNotificationSettingsBody = withRequestMeta({
  topics: z
    .array(z.object({ topic: SwitchableNotificationTopicSchema, enabled: z.boolean() }))
    .min(1)
    .max(4)
    .optional(),
  participants: z
    .array(z.object({ personId: z.uuid(), muted: z.boolean() }))
    .min(1)
    .max(30)
    .optional(),
  quietHours: z
    .object({
      enabled: z.boolean(),
      /** Omitted: the stored times, or the organization's default window. */
      start: QuietTime.optional(),
      end: QuietTime.optional(),
      /** Omitted: the stored facility, or the organization's only facility. */
      facilityId: z.uuid().optional(),
    })
    .optional(),
})
  .refine(
    (body) =>
      body.topics !== undefined || body.participants !== undefined || body.quietHours !== undefined,
    { message: 'Name at least one topic, participant or the quiet hours to change.' },
  )
  .openapi('UpdateNotificationSettingsRequest');
export type UpdateNotificationSettingsInput = z.infer<typeof UpdateNotificationSettingsBody>;

// ---------------------------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------------------------
const ok = (description: string, schema: z.ZodType) => ({
  description,
  content: { 'application/json': { schema } },
});
const err = (description: string) => ok(description, ErrorResponseSchema);

openApiRegistry.registerPath({
  method: 'get',
  path: '/me/notification-settings',
  summary: 'Notice topics, muted participants and quiet hours of the signed-in person (Proposed)',
  description:
    'Implements SPK-COMMS-011 (proposed amendment PA-20, DEC-124 pending). A read: available whether or not the capability is on; without stored choices it answers the defaults.',
  tags: [TAG],
  responses: {
    200: ok('The settings', NotificationSettingsSchema),
    401: err('Authentication required'),
  },
});
openApiRegistry.registerPath({
  method: 'patch',
  path: '/me/notification-settings',
  summary:
    'Switch a topic, mute or un-mute a participant, or set quiet hours; each choice saves on its own (Proposed)',
  description:
    'Implements SPK-COMMS-011 (proposed amendment PA-20, DEC-124 pending). Requires an Idempotency-Key header (§4.9). Refused with ACCESS_DENIED `CAPABILITY_DISABLED` while the organization has not turned notice topics on. Changes and cancellations cannot be named. Muting needs the permission to receive messages for the participant; un-muting never does.',
  tags: [TAG],
  request: {
    headers: z.object({ 'Idempotency-Key': z.string().min(8).max(128) }),
    body: { content: { 'application/json': { schema: UpdateNotificationSettingsBody } } },
  },
  responses: {
    200: ok('The settings after the change', NotificationSettingsSchema),
    400: err('Validation failed'),
    403: err('Access denied, or the capability is turned off'),
    404: err('The participant is not available'),
    409: err('Conflict (IDEMPOTENCY_*)'),
  },
});
