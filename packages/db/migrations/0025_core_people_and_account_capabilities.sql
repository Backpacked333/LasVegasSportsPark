-- Capability switches for proposed amendments PA-20 to PA-22 (people and account;
-- docs/package-a/proposed-specification-amendments.md): `notification_topics` (SPK-COMMS-011,
-- DEC-124), `person_colours` (SPK-IAM-008, DEC-125), `care_note_flags` (SPK-IAM-009, DEC-126) and
-- `pass_symbol` (SPK-ENTRY-010, DEC-127). Each is off until a system administrator turns it on,
-- naming DEC-016 or its own decision record. The two checks of 0024 are replaced by the same
-- checks over the catalogue plus these ids; nothing else changes. (Lanes of park-redesign-2 each
-- add their ids in their own core migration, 0021 to 0025, applied in order; the lists are made
-- cumulative when lanes merge: this one was written without lane D's 0024.)

alter table organization_capabilities
  drop constraint organization_capabilities_capability_check;
alter table organization_capabilities
  add constraint organization_capabilities_capability_check check (capability in (
    'memberships',
    'session_packages',
    'rentals',
    'parties',
    'tournaments',
    'point_of_sale',
    'access_hardware',
    'accounting',
    'youth_progression',
    'pickup_sessions',
    'assistant',
    'installments',
    'supervised_pickup',
    'advanced_fairness',
    'retention_tools',
    'liability_waivers',
    'per_session_pricing',
    'price_tiers_addons',
    'member_pricing',
    'message_sequences',
    'public_schedule',
    'uniforms',
    'open_amount_lines',
    'rental_rosters',
    'team_waitlist',
    'coach_messaging',
    'tentative_rsvp',
    'enough_to_play',
    'saved_payment_methods',
    'pay_time_installments',
    'money_documents',
    'slot_holds',
    'waitlist_offer_rules',
    'contact_log',
    'expected_absence',
    'notification_topics',
    'person_colours',
    'care_note_flags',
    'pass_symbol'
  ));

alter table organization_capabilities
  drop constraint organization_capabilities_applicability;
alter table organization_capabilities
  add constraint organization_capabilities_applicability check (
    decision_reference = 'DEC-016'
      or (capability = 'memberships' and decision_reference = 'DEC-072')
      or (capability = 'session_packages' and decision_reference = 'DEC-074')
      or (capability = 'rentals' and decision_reference = 'DEC-076')
      or (capability = 'parties' and decision_reference = 'DEC-077')
      or (capability = 'tournaments' and decision_reference = 'DEC-078')
      or (capability = 'point_of_sale' and decision_reference = 'DEC-079')
      or (capability = 'access_hardware' and decision_reference = 'DEC-080')
      or (capability = 'accounting' and decision_reference = 'DEC-081')
      or (capability = 'pickup_sessions' and decision_reference = 'DEC-082')
      or (capability = 'installments' and decision_reference = 'DEC-073')
      or (capability = 'supervised_pickup' and decision_reference = 'DEC-075')
      or (capability = 'liability_waivers' and decision_reference = 'DEC-095')
      or (capability = 'per_session_pricing' and decision_reference = 'DEC-096')
      or (capability = 'price_tiers_addons' and decision_reference = 'DEC-097')
      or (capability = 'member_pricing' and decision_reference = 'DEC-098')
      or (capability = 'message_sequences' and decision_reference = 'DEC-099')
      or (capability = 'public_schedule' and decision_reference = 'DEC-100')
      or (capability = 'uniforms' and decision_reference = 'DEC-101')
      or (capability = 'open_amount_lines' and decision_reference = 'DEC-102')
      or (capability = 'rental_rosters' and decision_reference = 'DEC-103')
      or (capability = 'team_waitlist' and decision_reference = 'DEC-104')
      or (capability = 'coach_messaging' and decision_reference = 'DEC-108')
      or (capability = 'tentative_rsvp' and decision_reference = 'DEC-064')
      or (capability = 'enough_to_play' and decision_reference = 'DEC-112')
      or (capability = 'saved_payment_methods' and decision_reference = 'DEC-116')
      or (capability = 'pay_time_installments' and decision_reference = 'DEC-117')
      or (capability = 'money_documents' and decision_reference = 'DEC-118')
      or (capability = 'slot_holds' and decision_reference = 'DEC-120')
      or (capability = 'waitlist_offer_rules' and decision_reference = 'DEC-121')
      or (capability = 'contact_log' and decision_reference = 'DEC-122')
      or (capability = 'expected_absence' and decision_reference = 'DEC-123')
      or (capability = 'notification_topics' and decision_reference = 'DEC-124')
      or (capability = 'person_colours' and decision_reference = 'DEC-125')
      or (capability = 'care_note_flags' and decision_reference = 'DEC-126')
      or (capability = 'pass_symbol' and decision_reference = 'DEC-127')
  );
