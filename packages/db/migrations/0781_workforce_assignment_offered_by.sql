-- 0781_workforce_assignment_offered_by.sql
-- SPK-STAFF-002, SPK-COMMS-002: who made an offer is told when it is declined. An assignment kept
-- only who proposed it (`created_by_person_id`), and somebody else may have made the offer, so the
-- person who made it is recorded when the assignment is offered. Null for a proposal and for an
-- offer the system made; for an offer made before this column, readers use who created it.
alter table assignments
  add column offered_by_person_id uuid,
  add constraint assignments_offered_by_fk
    foreign key (organization_id, offered_by_person_id) references persons (organization_id, id),
  add constraint assignments_offered_by_needs_offer
    check (offered_by_person_id is null or offered_at is not null);
