-- 0182_identity_person_colour_and_care_note_flags.sql
-- Identity module, proposed amendment PA-21 (redesign handoff M 3e, M 3h, M 5c; staff S 2a, S 2d).
--
-- (1) A person's colour chosen by the family (SPK-IAM-008; capability `person_colours`, DEC-125).
--     The handoff gives every household member one colour everywhere (chip, calendar stripe,
--     avatar ring, initials). Until now both apps derived it from the record's id. The family may
--     now choose one of the handoff's five person colours; it is stored as the colour's name, never
--     a colour value (each app's theme maps the name, so it works in both themes). Null means
--     "not chosen": the apps derive one as before. A colour is never the only cue: the name is
--     always beside it. Changing it is an ordinary revision-checked update of the person.
--
-- (2) Whether a care note shows as a flag at check-in (SPK-IAM-009; capability `care_note_flags`,
--     DEC-126). Every active note has shown on an arrival scan and as a flag on attendance
--     (migration 0181). The family may now say, per note, that it does not: the note stays
--     readable through the audited care-note reads; it is only left off the scan and the tile.
--     The default is true, today's behaviour, and the flag is ignored while the organization has
--     not turned the rule on. A note's text still never changes (the 0181 guard is untouched: the
--     flag is not one of the columns it freezes), and a retired note still cannot change at all.

alter table persons
  add column colour text
    constraint persons_colour_check
      check (colour is null or colour in ('pink', 'blue', 'orange', 'teal', 'purple'));

alter table person_care_notes
  add column flag_at_check_in boolean not null default true;
