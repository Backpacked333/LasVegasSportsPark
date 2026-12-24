-- 0223_catalog_scope_checks_search_path.sql
-- §5.8, SPK-AT-028: a backup must load with any PostgreSQL tool, also the database provider's own.
-- pg_restore loads rows with an empty search path. Five of the scope checks of migration 0209 call
-- another function of this schema by its bare name, so the first rental, membership, class pack or
-- party stopped a restore with "function catalog_json_int_between(...) does not exist". Our own
-- restore command works around it; now the functions carry the search path they were made with, and
-- nobody has to. Nothing they accept or refuse changes.
alter function catalog_scope_applies_to_valid(jsonb) set search_path from current;
alter function catalog_scope_resources_valid(jsonb) set search_path from current;
alter function catalog_scope_staffing_valid(jsonb) set search_path from current;
alter function catalog_membership_benefit_scope_valid(jsonb) set search_path from current;
alter function catalog_package_credits_scope_valid(jsonb) set search_path from current;
