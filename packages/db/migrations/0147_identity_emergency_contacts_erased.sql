-- 0147_identity_emergency_contacts_erased.sql
-- §4.14, §4.9: a deleted child's record holds nobody's name and number any more. The deletion
-- removes the emergency contacts of the people it deletes (`PrivacyErasureService`), and nobody adds
-- one afterwards: a guardian's save that was already running waits for the deletion and is refused,
-- as for every other thing attached to a person (migration 0133).

create trigger person_emergency_contact_lists_erased_guard
  before insert or update on person_emergency_contact_lists
  for each row execute function persons_erased_attach_guard('person_id');
create trigger person_emergency_contacts_erased_guard before insert on person_emergency_contacts
  for each row execute function persons_erased_attach_guard('person_id');
