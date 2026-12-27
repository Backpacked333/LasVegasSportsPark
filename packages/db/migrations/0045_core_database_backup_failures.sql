-- §5.8 recovery, §5.11 (operational issues must have owners): every attempt to back up the database
-- that failed, so GET /v1/ready can say it after a few in a row instead of when the last copy is a
-- day old. Written by the backup service. The run of failures ends with the next row in
-- database_backups (0027); an attempt that could not reach the database is no row here, because the
-- API then says that the database is unavailable.
--
-- `kind` says what stood in the way, in one of a few words: GET /v1/ready is public, so the text of
-- the error (names of hosts, folders and buckets) stays in the log of the backup service (§4.14).
--
-- Append-only, and without an organization for the reason given in 0027.
create table database_backup_failures (
  id uuid primary key,
  kind text not null check (
    kind in ('disk_full', 'folder', 'storage_refused', 'storage_away', 'database', 'settings', 'other')
  ),
  app_version text check (app_version is null or length(app_version) between 1 and 200),
  created_at timestamptz not null default now()
);
create index database_backup_failures_created_idx on database_backup_failures (created_at desc);
create trigger database_backup_failures_append_only
  before update or delete on database_backup_failures
  for each row execute function forbid_mutation();
