/**
 * What an operator installs in the identity service's own database (deploy/sign-in, spec §4.14,
 * SPK-IAM-002), against a table shaped like the service's. That the service itself works with it is
 * the end-to-end rehearsal's part (apps/staff/e2e/sign-in/run.mjs).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPgliteDatabase, type Db } from './client';

const FOLDER = new URL('../../../deploy/sign-in/', import.meta.url);
const read = (name: string) => readFileSync(new URL(name, FOLDER), 'utf8');
const FILE = read('access-token-hook.sql');
const ADA = '01a1c000-0000-4000-8000-0000000000a1';

describe('deploy/sign-in: the file installed at the identity service (§4.14)', () => {
  let db: Db;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ db, close } = await createPgliteDatabase());
    for (const statement of [
      'create role supabase_auth_admin',
      'create role anon',
      // As at the provider: whoever runs the file neither owns the service's table nor is a superuser.
      'create role project_owner',
      'create schema auth authorization supabase_auth_admin',
      `create table auth.users (id uuid primary key, email text, phone text, encrypted_password text,
         email_confirmed_at timestamptz, phone_confirmed_at timestamptz,
         confirmation_sent_at timestamptz, last_sign_in_at timestamptz)`,
      'alter table auth.users owner to supabase_auth_admin',
      'grant usage on schema auth to project_owner',
      'grant select, trigger on auth.users to project_owner',
      `do $$ begin execute format('grant create on database %I to project_owner', current_database()); end $$`,
      'set role project_owner',
    ])
      await sql.raw(statement).execute(db);
    // Twice, because an operator may run it again after a new version of it.
    await sql.raw(FILE).execute(db);
    await sql.raw(FILE).execute(db);
    await sql.raw('set role supabase_auth_admin').execute(db);
  }, 60_000);
  afterAll(async () => {
    await close();
  });

  async function account(values: { mailed: boolean }) {
    await sql`delete from auth.users`.execute(db);
    await sql`
      insert into auth.users (id, email, encrypted_password, confirmation_sent_at)
      values (${ADA}, 'ada@example.test', 'typed by somebody', ${values.mailed ? sql`now()` : null})
    `.execute(db);
  }
  async function password(): Promise<string | null | undefined> {
    const { rows } = await sql<{ encrypted_password: string | null }>`
      select encrypted_password from auth.users where id = ${ADA}
    `.execute(db);
    return rows[0]?.encrypted_password;
  }

  it('SPK-IAM-002: the password typed before the address was proven ends with the proof', async () => {
    await account({ mailed: true });
    await sql`update auth.users set last_sign_in_at = now()`.execute(db);
    expect(await password()).toBe('typed by somebody');
    await sql`update auth.users set email_confirmed_at = now()`.execute(db);
    expect(await password()).toBeNull();
    // The one its owner chooses then is an ordinary password.
    await sql`update auth.users set encrypted_password = 'chosen by ada'`.execute(db);
    await sql`update auth.users set last_sign_in_at = now()`.execute(db);
    expect(await password()).toBe('chosen by ada');
  });

  it('§4.14: an account made in the console, which was sent no code, keeps its password', async () => {
    await account({ mailed: false });
    await sql`update auth.users set email_confirmed_at = now()`.execute(db);
    expect(await password()).toBe('typed by somebody');
  });

  it('SPK-IAM-002: the token says an address is proven only after the confirmation', async () => {
    const claims = async (email: string) => {
      const event = { user_id: ADA, claims: { email, email_verified: true } };
      const { rows } = await sql<{ event: { claims: Record<string, unknown> } }>`
        select identity_hooks.verified_contacts(${JSON.stringify(event)}::jsonb) as event
      `.execute(db);
      return rows[0]?.event.claims;
    };
    await account({ mailed: true });
    expect(await claims('ada@example.test')).toMatchObject({ email_verified: false });
    await sql`update auth.users set email_confirmed_at = now()`.execute(db);
    expect(await claims('Ada@example.test')).toMatchObject({ email_verified: true });
    expect(await claims('someone.else@example.test')).toMatchObject({ email_verified: false });
  });

  it("§4.14: the database host's data interface can call neither function", async () => {
    await sql.raw('reset role').execute(db);
    const { rows } = await sql<{ name: string; open: boolean }>`
      select p.proname as name, has_schema_privilege('anon', p.pronamespace, 'USAGE')
        or has_function_privilege('anon', p.oid, 'EXECUTE') as open
      from pg_proc p where p.pronamespace = 'identity_hooks'::regnamespace order by 1
    `.execute(db);
    expect(rows).toEqual([
      { name: 'forget_unproven_password', open: false },
      { name: 'verified_contacts', open: false },
    ]);
  });
});

describe('deploy/sign-in: the emails of the identity service (§4.14, §6.7)', () => {
  const emails = readdirSync(FOLDER).filter((name) => name.endsWith('.html'));

  it('§4.14: none holds a link, so no session is ever put into the address of a page', () => {
    expect(emails).toHaveLength(3);
    for (const name of emails) {
      expect(read(name), name).not.toMatch(/https?:|href|\.ConfirmationURL|\.TokenHash|\.SiteURL/);
    }
    expect(read('email-not-used.html')).not.toContain('{{');
  });

  it('§6.7: the set-up guide gives the operator the texts as they are here', () => {
    const guide = readFileSync(new URL('../../docs/deploy/production.md', FOLDER), 'utf8');
    for (const name of emails) expect(guide, name).toContain(read(name));
  });
});
