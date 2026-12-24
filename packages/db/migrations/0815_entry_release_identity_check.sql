-- 0815_entry_release_identity_check.sql
-- SPK-ENTRY-007 ("collecting person", "verification outcome"): the online check says who may collect
-- a child; it cannot say that the adult at the desk is that person. A release can now record how
-- staff matched the two: a photo ID they looked at, an adult they know, or that adult's pass. It is
-- evidence about a named person, so a release to a described stranger never carries one. Releases
-- recorded before this migration keep null (nobody was asked).
alter table release_records
  add column identity_check text
    check (identity_check in ('photo_id', 'known_to_staff', 'pass')),
  add constraint release_records_identity_check_names_person
    check (identity_check is null or collector_person_id is not null);
