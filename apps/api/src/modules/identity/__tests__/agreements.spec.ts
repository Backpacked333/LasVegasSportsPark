import { GUARDIAN_STATEMENT, newId, type MyAgreements } from '@sportspark/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AuditWriter, CLOCK, MODULE_SETTINGS, UnitOfWork } from '../../../kernel';
import { createTestApp, type TestApp } from '../../../testing/test-app';
import { IdentityModule } from '../identity.module';
import { IdentitySettings, type IdentitySettingsValue } from '../identity.settings';
import { AgreementsService } from '../services/agreements.service';
import {
  authHeaderForAccount,
  authHeaderForPerson,
  createAccountFixture,
  createPersonFixture,
  createRelationshipFixture,
} from '../testing/identity-fixtures';

/** SPK-IAM-001, §4.7, §4.14 (migration 0131): what an account agreed to, and which wording of it. */
describe('the privacy notice, the terms and the parent statement (SPK-IAM-001, §4.14)', () => {
  let t: TestApp;
  let bare: TestApp;

  beforeAll(async () => {
    t = await createTestApp({
      imports: [IdentityModule],
      principalResolver: 'module',
      clockStart: '2026-11-06T15:00:00Z',
      env: {
        IDENTITY_PRIVACY_NOTICE_URL: 'https://www.example.org/privacy',
        IDENTITY_TERMS_URL: 'https://www.example.org/terms',
        IDENTITY_AGREEMENTS_VERSION: '2026-11-01',
      },
    });
    bare = await createTestApp({ imports: [IdentityModule], principalResolver: 'module' });
  });
  afterAll(async () => {
    await t.close();
    await bare.close();
  });

  const accept = (app: TestApp, header: { Authorization: string }, accept: object[]) =>
    app.http
      .post('/v1/me/agreements')
      .set(header)
      .set('Idempotency-Key', `k-${newId()}`)
      .send({ accept, client: 'ios' });
  const rows = (accountId: string) =>
    t.db
      .selectFrom('account_agreements')
      .selectAll()
      .where('account_id', '=', accountId)
      .orderBy('document')
      .execute();

  it('§4.14: an account without a record yet accepts both; version, signer, time and app are kept', async () => {
    const account = await createAccountFixture(t, { personId: null });
    const header = await authHeaderForAccount(t, account.id);
    const before = await t.http.get('/v1/me/agreements').set(header);
    expect(before.status).toBe(200);
    expect(before.body).toEqual({
      version: '2026-11-01',
      documents: [
        { document: 'privacy', url: 'https://www.example.org/privacy', accepted: false },
        { document: 'terms', url: 'https://www.example.org/terms', accepted: false },
      ],
      toAccept: ['privacy', 'terms'],
      accepted: [],
    });

    const both = [
      { document: 'privacy', version: '2026-11-01' },
      { document: 'terms', version: '2026-11-01' },
    ];
    const done = await accept(t, header, both);
    expect(done.status).toBe(201);
    expect(done.body.toAccept).toEqual([]);
    expect(await rows(account.id)).toEqual([
      expect.objectContaining({
        document: 'privacy',
        version: '2026-11-01',
        person_id: null,
        client: 'ios',
        accepted_at: t.clock.now(),
      }),
      expect.objectContaining({ document: 'terms', version: '2026-11-01' }),
    ]);
    // A repeat changes nothing: the first acceptance is the one on record.
    t.clock.advance(3_600_000);
    expect((await accept(t, header, both)).status).toBe(201);
    expect(await rows(account.id)).toHaveLength(2);
    const audited = await t.db
      .selectFrom('audit_records')
      .select('details')
      .where('action', '=', 'identity.accept_agreements')
      .execute();
    expect(audited).toHaveLength(2);
  });

  it('§4.7: a new version asks again, and what was accepted before stays on record', async () => {
    const personId = await createPersonFixture(t, { kind: 'adult' });
    const account = await createAccountFixture(t, { personId });
    const header = await authHeaderForAccount(t, account.id);
    await accept(t, header, [
      { document: 'privacy', version: '2026-11-01' },
      { document: 'terms', version: '2026-11-01' },
    ]);
    const settings = t.app.get<IdentitySettingsValue>(MODULE_SETTINGS(IdentitySettings.module));
    const later = new AgreementsService(
      t.db,
      t.app.get(CLOCK),
      { ...settings, AGREEMENTS_VERSION: '2027-02-01' },
      t.app.get(UnitOfWork),
      t.app.get(AuditWriter),
    );
    const principal = {
      kind: 'user' as const,
      organizationId: t.organizationId,
      accountId: account.id,
      personId,
    } as never;
    const asked: MyAgreements = await later.mine(principal);
    expect(asked.version).toBe('2027-02-01');
    expect(asked.toAccept).toEqual(['privacy', 'terms']);
    // The old wording can no longer be accepted; the new one is a new row beside the old one.
    await expect(
      later.accept(
        principal,
        { accept: [{ document: 'privacy', version: '2026-11-01' }], client: 'android' },
        null,
      ),
    ).rejects.toMatchObject({ details: { code: 'AGREEMENT_VERSION_CHANGED' } });
    const again = await later.accept(
      principal,
      { accept: [{ document: 'privacy', version: '2027-02-01' }], client: 'android' },
      null,
    );
    expect(again.toAccept).toEqual(['terms']);
    expect((await rows(account.id)).map((r) => [r.document, r.version, r.person_id])).toEqual(
      expect.arrayContaining([
        ['privacy', '2026-11-01', personId],
        ['privacy', '2027-02-01', personId],
        ['terms', '2026-11-01', personId],
      ]),
    );
  });

  it('§4.14: while the documents are not set up nothing is shown, asked or accepted, and the start lists them as not set', async () => {
    const account = await createAccountFixture(bare, { personId: null });
    const header = await authHeaderForAccount(bare, account.id);
    const mine = await bare.http.get('/v1/me/agreements').set(header);
    expect(mine.body).toEqual({ version: null, documents: [], toAccept: [], accepted: [] });
    const refused = await accept(bare, header, [{ document: 'terms', version: '1' }]);
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ code: 'AGREEMENT_NOT_PUBLISHED' });
    expect(bare.config.unsetPolicySettings.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        'IDENTITY_PRIVACY_NOTICE_URL',
        'IDENTITY_TERMS_URL',
        'IDENTITY_AGREEMENTS_VERSION',
      ]),
    );
    expect((await bare.http.get('/v1/me/agreements')).status).toBe(401);
  });

  it("SPK-IAM-002: only the child's parent or guardian makes the statement, about one child, in the words in force", async () => {
    const parentId = await createPersonFixture(t, { kind: 'adult' });
    const helperId = await createPersonFixture(t, { kind: 'adult' });
    const childId = await createPersonFixture(t, { kind: 'child' });
    const parent = await createAccountFixture(t, { personId: parentId });
    await createAccountFixture(t, { personId: helperId });
    await createRelationshipFixture(t, { actorPersonId: parentId, subjectPersonId: childId });
    await createRelationshipFixture(t, {
      actorPersonId: helperId,
      subjectPersonId: childId,
      kind: 'delegate',
      permissions: ['view', 'collect'],
    });
    const statement = {
      document: 'guardian_statement',
      version: GUARDIAN_STATEMENT.version,
      childPersonId: childId,
    };
    const header = await authHeaderForPerson(t, parentId);
    expect((await accept(t, header, [statement])).status).toBe(201);
    expect(await rows(parent.id)).toEqual([
      expect.objectContaining({
        document: 'guardian_statement',
        version: '1',
        child_person_id: childId,
        person_id: parentId,
      }),
    ]);
    expect((await accept(t, header, [{ ...statement, version: '0' }])).body.details).toMatchObject({
      code: 'AGREEMENT_VERSION_CHANGED',
    });
    expect((await accept(t, header, [{ ...statement, childPersonId: undefined }])).status).toBe(
      400,
    );
    const helper = await accept(t, await authHeaderForPerson(t, helperId), [statement]);
    expect(helper.status).toBe(404);
  });

  it('§4.7: the database refuses to change, delete or repeat an acceptance, or a statement about no child', async () => {
    const [row] = await t.db.selectFrom('account_agreements').selectAll().limit(1).execute();
    await expect(
      t.db.updateTable('account_agreements').set({ version: 'other' }).execute(),
    ).rejects.toThrow(/append-only/);
    await expect(t.db.deleteFrom('account_agreements').execute()).rejects.toThrow(/append-only/);
    await expect(
      t.db
        .insertInto('account_agreements')
        .values({ ...row!, id: newId() })
        .execute(),
    ).rejects.toThrow(/account_agreements_once_idx/);
    await expect(
      t.db
        .insertInto('account_agreements')
        .values({ ...row!, id: newId(), document: 'guardian_statement', child_person_id: null })
        .execute(),
    ).rejects.toThrow(/check constraint/);
  });
});
