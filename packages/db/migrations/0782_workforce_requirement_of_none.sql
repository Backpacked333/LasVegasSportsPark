-- 0782_workforce_requirement_of_none.sql
-- SPK-STAFF-002, SPK-READY-001: staff can say that a game needs none of a role (0), so a game
-- whose schedule plan asks for a referee can be ready without one.
alter table assignment_requirements
  drop constraint assignment_requirements_required_count_check,
  add constraint assignment_requirements_required_count_check
    check (required_count between 0 and 50);
