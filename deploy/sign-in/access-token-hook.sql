-- Two things the identity service needs from us (spec §4.14 verified identity, SPK-IAM-002). Run this
-- file once in the SQL editor of the project the identity service belongs to, then choose the first
-- function there as the "custom access token" hook: schema identity_hooks, function
-- verified_contacts. docs/deploy/production.md section 3d says where.
--
-- 1. verified_contacts says in every access token whether the person proved their email address and
--    phone number. Without it the token does not say so at the top level, and this product then
--    treats every address as unproven: nobody can claim a family record by email. What the token
--    carries in user_metadata is no proof, because the person can write it. The answer comes from the
--    service's own confirmation columns, for the address the account has now.
-- 2. forget_unproven_password ends the password an account was opened with when its address is
--    confirmed. Anybody can open an account with somebody else's address and a password of their own;
--    the service keeps that first password, so the owner's code would open the account to both. The
--    sign-in page sets the owner's password right after the code, and "Forgot password" does it later.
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

create or replace function identity_hooks.forget_unproven_password()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.encrypted_password := null;
  return new;
end;
$$;

-- Only where the service sent a code: an account made and confirmed in the console keeps the
-- password the operator gave it. "or replace", because only the table's owner may drop a trigger.
create or replace trigger forget_unproven_password
  before update on auth.users
  for each row
  when (old.email_confirmed_at is null
    and new.email_confirmed_at is not null
    and old.confirmation_sent_at is not null)
  execute function identity_hooks.forget_unproven_password();

-- Only the identity service may call them.
revoke all on function identity_hooks.verified_contacts(jsonb) from public;
revoke all on function identity_hooks.forget_unproven_password() from public;
do $$
declare role_name text;
begin
  foreach role_name in array array['anon', 'authenticated', 'service_role'] loop
    if exists (select from pg_roles where rolname = role_name) then
      execute format('revoke all on schema identity_hooks from %I', role_name);
      execute format('revoke all on function identity_hooks.verified_contacts(jsonb) from %I', role_name);
      execute format('revoke all on function identity_hooks.forget_unproven_password() from %I', role_name);
    end if;
  end loop;
end;
$$;
grant usage on schema identity_hooks to supabase_auth_admin;
grant execute on function identity_hooks.verified_contacts(jsonb) to supabase_auth_admin;
