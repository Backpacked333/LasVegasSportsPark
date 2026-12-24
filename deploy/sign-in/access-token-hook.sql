-- Says in every access token whether the person proved their email address and phone number
-- (spec §4.14 verified identity, SPK-IAM-002). Run it once in the SQL editor of the project the
-- identity service belongs to, then choose it there as the "custom access token" hook: schema
-- identity_hooks, function verified_contacts. docs/deploy/production.md section 3d says where.
--
-- Without it the token does not say so at the top level, and this product then treats every address
-- as unproven: nobody can claim a family record by email. What the token carries in user_metadata is
-- no proof, because the person can write it.
--
-- The answer comes from the service's own confirmation columns, for the address the account has now.
create schema if not exists identity_hooks;
revoke all on schema identity_hooks from public;

create or replace function identity_hooks.verified_contacts(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  claims jsonb := coalesce(event -> 'claims', '{}'::jsonb);
  person record;
begin
  -- Whatever the claims said before is taken out first, so a missing row never leaves a "true".
  claims := claims - 'email_verified' - 'phone_number' - 'phone_number_verified'
    || jsonb_build_object('email_verified', false);
  select u.email, u.email_confirmed_at, u.phone, u.phone_confirmed_at
    into person
    from auth.users u
    where u.id = (event ->> 'user_id')::uuid;
  if found then
    claims := claims || jsonb_build_object(
      'email_verified',
      person.email_confirmed_at is not null
        and coalesce(person.email, '') <> ''
        and lower(person.email) = lower(coalesce(claims ->> 'email', ''))
    );
    if coalesce(person.phone, '') <> '' then
      claims := claims || jsonb_build_object(
        'phone_number', '+' || ltrim(person.phone, '+'),
        'phone_number_verified', person.phone_confirmed_at is not null
      );
    end if;
  end if;
  return jsonb_set(event, '{claims}', claims);
end;
$$;

-- Only the identity service may call it.
revoke all on function identity_hooks.verified_contacts(jsonb) from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select from pg_roles where rolname = role_name) then
      execute format('revoke all on schema identity_hooks from %I', role_name);
      execute format('revoke all on function identity_hooks.verified_contacts(jsonb) from %I', role_name);
    end if;
  end loop;
end;
$$;
grant usage on schema identity_hooks to supabase_auth_admin;
grant execute on function identity_hooks.verified_contacts(jsonb) to supabase_auth_admin;
