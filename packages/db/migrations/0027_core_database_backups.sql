-- §5.8 recovery, §5.11 (operational issues must have owners): what the scheduled backup did, as
-- facts in the database it protects, so GET /v1/ready can say when the last backup succeeded and a
-- person is told when one is missing. Written by the backup service after the encrypted dump and
-- its manifest reached every configured destination; a failed attempt writes nothing, so the age of
-- the newest row is the signal.
--
-- database_backup_checks: each time a backup was restored into an empty throwaway database and
-- compared with its manifest (applied migrations and the row count of every table).
--
-- Both are append-only. Documented exception to "every operational table has organization_id"
-- (CLAUDE.md): a backup is a fact about the whole database, like schema_migrations and
-- database_restores.
create table database_backups (
  id uuid primary key,
  backup_id text not null unique check (length(backup_id) between 1 and 200),
  taken_at timestamptz not null,
  file_name text not null check (length(file_name) between 1 and 300),
  size_bytes bigint not null check (size_bytes > 0),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  -- The scheduled backup never writes an unencrypted file (§4.14 protected storage).
  encrypted boolean not null check (encrypted),
  destinations text[] not null check (cardinality(destinations) >= 1),
  migrations_digest text not null check (length(migrations_digest) between 1 and 128),
  app_version text check (app_version is null or length(app_version) between 1 and 200),
  created_at timestamptz not null default now()
);
create index database_backups_taken_idx on database_backups (taken_at desc);
create trigger database_backups_append_only
  before update or delete on database_backups
  for each row execute function forbid_mutation();

create table database_backup_checks (
  id uuid primary key,
  -- Not a foreign key: a restored database checks backups its own ledger may not list.
  backup_id text not null check (length(backup_id) between 1 and 200),
  checked_at timestamptz not null,
  passed boolean not null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index database_backup_checks_checked_idx on database_backup_checks (checked_at desc);
create trigger database_backup_checks_append_only
  before update or delete on database_backup_checks
  for each row execute function forbid_mutation();
