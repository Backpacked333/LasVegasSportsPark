-- 1074_communications_thread_message_kind.sql
-- Communications module (SPK-COMMS-010, proposed amendment PA-12; handoff M 4d, M 1i, staff "Team
-- messages"): a new message in a thread reaches the other side as an ordinary operational notice
-- of the new kind 'thread_message' (in-app always; push, email and text follow the channels the
-- operator approves, DEC-020 and DEC-062 pending). The notice names the team and who wrote, never
-- the message's text. The kind check is replaced with the same list plus the new kind, and
-- NotificationKindSchema lists exactly these.

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check check (kind in (
  'registration_outcome', 'team_invitation', 'placement', 'waitlist_offer',
  'schedule_published', 'schedule_changed', 'cancellation', 'payment_attention',
  'assignment_offer', 'result_published', 'renewal_opportunity', 'youth_feedback',
  'staff_broadcast', 'availability_request', 'activity_reminder', 'result_reminder',
  'team_place_offer', 'team_waiting_list', 'injury_report', 'thread_message'
));
