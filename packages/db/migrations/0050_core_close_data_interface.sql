-- §4.14 least privilege: a hosted database can come with a data interface of its own, a public HTTP
-- address that reads the schema with roles the provider made (anon, authenticated, service_role),
-- and default privileges that grant those roles everything created in it. This product never uses
-- that interface: only the API reads the database, as the owner of the tables. Row level security
-- does not stop service_role, and a grant nobody asked for should not rest on it anyway.
--
-- close_data_interface() takes every right on the current schema's tables, views, sequences and
-- functions from those roles, and the default privileges that would hand them the next ones. It
-- changes nothing where the roles do not exist (a developer's machine, a server of our own). The
-- migration runner calls it after every file and at the end of every run (packages/db/src/migrate.ts),
-- so an object added later, or a grant made by hand, is closed by the next run.
--
-- Only what the asking role may change is touched: an extension's objects and another role's are
-- left alone, and GET /v1/ready and `pnpm db:migrate --status` name what stays open.
create or replace function close_data_interface() returns void
language plpgsql
as $$
declare
  outside text;
  target record;
begin
  select string_agg(quote_ident(rolname), ', ' order by rolname) into outside
    from pg_roles where rolname in ('anon', 'authenticated', 'service_role');
  if outside is null then
    return;
  end if;

  -- USAGE, not MEMBER: whoever makes a role is a member of it without the right to act as it, and one
  -- such role would stop the whole run here.
  for target in
    select d.defaclrole::regrole::text as creator,
           case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences'
             when 'f' then 'functions' when 'T' then 'types' end as kind
    from pg_default_acl d
    where d.defaclnamespace = current_schema()::regnamespace
      and d.defaclobjtype in ('r', 'S', 'f', 'T')
      and pg_has_role(current_user, d.defaclrole, 'USAGE')
  loop
    execute format('alter default privileges for role %s in schema %I revoke all on %s from %s',
      target.creator, current_schema(), target.kind, outside);
  end loop;

  for target in
    select c.oid::regclass as name, c.relkind = 'S' as is_sequence
    from pg_class c
    where c.relnamespace = current_schema()::regnamespace
      and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      and pg_has_role(current_user, c.relowner, 'USAGE')
      and not exists (select from pg_depend d
        where d.classid = 'pg_class'::regclass and d.objid = c.oid and d.deptype = 'e')
      and (
        exists (select from aclexplode(c.relacl) a
          where a.grantee = 0 or a.grantee in (select oid from pg_roles
            where rolname in ('anon', 'authenticated', 'service_role')))
        or exists (select from pg_attribute t, aclexplode(t.attacl) a
          where t.attrelid = c.oid and t.attacl is not null
            and (a.grantee = 0 or a.grantee in (select oid from pg_roles
              where rolname in ('anon', 'authenticated', 'service_role'))))
      )
  loop
    execute format('revoke all on %s %s from public, %s',
      case when target.is_sequence then 'sequence' else 'table' end, target.name, outside);
  end loop;

  -- Everybody may run a new function unless told otherwise, so these rights go too.
  for target in
    select p.oid::regprocedure as name
    from pg_proc p
    where p.pronamespace = current_schema()::regnamespace
      and pg_has_role(current_user, p.proowner, 'USAGE')
      and not exists (select from pg_depend d
        where d.classid = 'pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e')
      and exists (select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
        where a.grantee = 0 or a.grantee in (select oid from pg_roles
          where rolname in ('anon', 'authenticated', 'service_role')))
  loop
    execute format('revoke all on routine %s from public, %s', target.name, outside);
  end loop;

  if exists (select from pg_namespace n
    where n.nspname = current_schema() and pg_has_role(current_user, n.nspowner, 'USAGE')) then
    execute format('revoke all on schema %I from %s', current_schema(), outside);
  end if;
end;
$$;

select close_data_interface();
