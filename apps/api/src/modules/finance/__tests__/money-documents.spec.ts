import { createHash } from 'node:crypto';
import { newId } from '@sportspark/contracts';
import { json, pgConstraintName, pgErrorCode, seedOrganization } from '@sportspark/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { requestLogMiddleware } from '../../../kernel/http/request-log.middleware';
import { setCapability, type TestApp } from '../../../testing';
import { idempotencyStoreContains } from '../../../testing/idempotency-store';
import { FakePaymentTokens, FakeSetupTokens } from '../providers/fake-payment.provider';
import { createCapturedPaymentFixture, createObligationFixture } from '../testing/finance-fixtures';
import { pdfShownText, pdfXrefOffsets } from '../testing/pdf-text';
import {
  adult,
  child,
  drain,
  financeTestApp,
  key,
  MINUTE,
  post,
  staff,
  type Actor,
} from './support';

const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function refusal(promise: Promise<unknown>): Promise<{ code?: string; constraint?: string }> {
  try {
    await promise;
  } catch (error) {
    return { code: pgErrorCode(error), constraint: pgConstraintName(error) };
  }
  throw new Error('expected the database to reject the statement');
}

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const LINK_PATH = /^\/v1\/money-documents\/([0-9a-f-]{36})\.pdf\?key=([A-Za-z0-9_-]{43})$/u;
/** The secret inside a link's path (its `key`). */
const secretOf = (path: string): string => LINK_PATH.exec(path)?.[2] ?? '';

/**
 * Receipts and yearly summaries as documents (SPK-PAY-019, proposed amendment PA-17; capability
 * `money_documents`, DEC-118 pending; handoff M 4b "Download PDF" and M 4a "Tax summary"). The
 * clock starts on 30 December 2025 (10:00 in Los Angeles) and only moves forward.
 */
describe('money documents (SPK-PAY-019, PA-17)', () => {
  let t: TestApp;
  let finance: Actor;
  let desk: Actor;
  let coach: Actor;

  beforeAll(async () => {
    t = await financeTestApp({
      clockStart: '2025-12-30T18:00:00Z',
      capabilities: ['saved_payment_methods', 'money_documents'],
    });
    finance = await staff(t, ['finance_operator']);
    desk = await staff(t, ['front_desk']);
    coach = await staff(t, ['coach']);
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await setCapability(t.db, t.organizationId, 'money_documents', true);
  });

  const receiptLink = (actor: Actor, paymentId: string, idempotencyKey = key()) =>
    post(t, `/v1/payments/${paymentId}/receipt-document`, actor.header, {}, idempotencyKey);
  const summaryLink = (actor: Actor, personId: string, year: number) =>
    post(t, `/v1/people/${personId}/payment-summary-document`, actor.header, { year });
  /** Opens a link with no session at all, as a browser or a PDF viewer does. */
  const open = (path: string) =>
    t.http
      .get(path)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  async function shown(path: string): Promise<string[]> {
    const res = await open(path);
    expect(res.status).toBe(200);
    return pdfShownText(res.body as Buffer);
  }
  const fee = (debtorPersonId: string, amountMinor: number, description: string) =>
    createObligationFixture(t, {
      debtorPersonId,
      amountMinor,
      description,
      dueAt: new Date(t.clock.now().getTime() + 6 * DAY),
    });
  async function nameOf(personId: string): Promise<{ given: string; family: string }> {
    const row = await t.db
      .selectFrom('persons')
      .select(['given_name', 'family_name'])
      .where('id', '=', personId)
      .executeTakeFirstOrThrow();
    return { given: row.given_name, family: row.family_name };
  }

  it('SPK-PAY-019: the payer opens the receipt of a payment as a PDF made from the recorded facts; it names no person and no provider reference', async () => {
    const dana = await adult(t);
    const maya = await child(t, [dana]);
    const card = await post(t, '/v1/me/payment-methods', dana.header, {
      setupToken: FakeSetupTokens.visa,
    });
    expect(card.status).toBe(201);
    const obligationId = await fee(maya, 12_000, 'Spring Rec League (under 10)');
    const paid = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodId: card.body.id,
    });
    expect(paid.status).toBe(201);
    expect(paid.body.payment.status).toBe('succeeded');
    await drain(t);
    const paymentId = paid.body.payment.id as string;

    const link = await receiptLink(dana, paymentId);
    expect(link.status).toBe(201);
    expect(link.body).toMatchObject({
      kind: 'receipt',
      fileName: `receipt-${paymentId.slice(0, 8)}.pdf`,
      // Ten minutes (`moneyDocuments.linkMinutes`) on the service clock.
      expiresAt: new Date(t.clock.now().getTime() + 10 * MINUTE).toISOString(),
    });
    expect(secretOf(link.body.path as string)).toHaveLength(43);

    const res = await open(link.body.path as string);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-disposition']).toBe(
      `inline; filename="receipt-${paymentId.slice(0, 8)}.pdf"`,
    );
    const pdf = res.body as Buffer;
    expect(pdf.subarray(0, 9).toString('latin1')).toBe('%PDF-1.4\n');
    expect(pdfXrefOffsets(pdf)).toHaveLength(7);
    expect(pdfShownText(pdf)).toEqual([
      'Main complex',
      'Receipt',
      'Paid Dec 30, 2025',
      `Reference ${paymentId}`,
      'Paid with Visa ending 4242',
      'Spring Rec League (under 10)',
      '$120.00',
      'Paid',
      '$120.00',
      'Made Dec 30, 2025 from the recorded payment. Dates use the America/Los_Angeles time zone.',
    ]);

    // What it never carries: a person's name, the provider's references, the saved method's id.
    const text = pdf.toString('latin1');
    for (const person of [await nameOf(dana.personId), await nameOf(maya)]) {
      expect(text).not.toContain(person.given);
      expect(text).not.toContain(person.family);
    }
    const attempt = await t.db
      .selectFrom('payment_attempts')
      .select(['provider_reference', 'payment_method_ref', 'payment_method_id'])
      .where('id', '=', paymentId)
      .executeTakeFirstOrThrow();
    expect(attempt.provider_reference).toBeTruthy();
    expect(text).not.toContain(attempt.provider_reference as string);
    expect(text).not.toContain(attempt.payment_method_ref);
    expect(text).not.toContain(attempt.payment_method_id as string);
    expect(text).not.toContain(dana.personId);
    expect(text).not.toContain(maya);
  });

  it('SPK-PAY-019, §4.10: asking for a receipt link is authorized exactly like reading the payment', async () => {
    const dana = await adult(t);
    const stranger = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 4_500,
    });
    for (const actor of [dana, finance, desk, stranger, coach]) {
      const read = await t.http.get(`/v1/payments/${paymentAttemptId}`).set(actor.header);
      const link = await receiptLink(actor, paymentAttemptId);
      expect([read.status, link.status]).toEqual(read.status === 200 ? [200, 201] : [404, 404]);
    }
    // The payer and finance staff may; another household and a coach learn nothing.
    expect((await receiptLink(dana, paymentAttemptId)).status).toBe(201);
    expect((await receiptLink(stranger, paymentAttemptId)).status).toBe(404);
    expect((await receiptLink(coach, paymentAttemptId)).status).toBe(404);
    // A payment that does not exist answers the same.
    expect((await receiptLink(dana, newId())).status).toBe(404);
    // No session, no link.
    const anonymous = await t.http
      .post(`/v1/payments/${paymentAttemptId}/receipt-document`)
      .set('Idempotency-Key', key())
      .send({});
    expect(anonymous.status).toBe(401);
  });

  it('SPK-PAY-019: only a payment that went through has a receipt', async () => {
    const dana = await adult(t);
    const obligationId = await fee(dana.personId, 3_000, 'Drop-in pass');
    const declined = await post(t, `/v1/obligations/${obligationId}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.decline,
    });
    expect(declined.status).toBe(201);
    expect(declined.body.payment.status).toBe('failed');
    const link = await receiptLink(dana, declined.body.payment.id as string);
    expect(link.status).toBe(409);
    expect(link.body.details).toMatchObject({ code: 'RECEIPT_NOT_AVAILABLE', status: 'failed' });
  });

  it('SPK-PAY-019, ADR-002: with the capability off no link is made, and a caller who cannot see the record still learns nothing', async () => {
    const dana = await adult(t);
    const stranger = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 2_000,
    });
    const before = await receiptLink(dana, paymentAttemptId);
    expect(before.status).toBe(201);
    await setCapability(t.db, t.organizationId, 'money_documents', false);
    for (const res of [
      await receiptLink(dana, paymentAttemptId),
      await summaryLink(dana, dana.personId, 2025),
      await receiptLink(finance, paymentAttemptId),
    ]) {
      expect(res.status).toBe(403);
      expect(res.body.details).toMatchObject({ code: 'CAPABILITY_DISABLED' });
    }
    expect((await receiptLink(stranger, paymentAttemptId)).status).toBe(404);
    expect((await summaryLink(stranger, dana.personId, 2025)).status).toBe(404);
    // The reads themselves are untouched by the capability.
    expect((await t.http.get(`/v1/payments/${paymentAttemptId}`).set(dana.header)).status).toBe(
      200,
    );
  });

  it('SPK-PAY-019, §4.14: a link secret is returned once, stored only as its SHA-256, never replayed, and stops working when it expires', async () => {
    const dana = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 2_500,
    });
    const idempotencyKey = key();
    const link = await receiptLink(dana, paymentAttemptId, idempotencyKey);
    expect(link.status).toBe(201);
    const path = link.body.path as string;
    const secret = secretOf(path);

    // The row holds the hash and nothing that could open the document.
    const row = await t.db
      .selectFrom('money_document_links')
      .selectAll()
      .where('id', '=', link.body.id as string)
      .executeTakeFirstOrThrow();
    expect(row.token_hash).toBe(sha256(secret));
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row).toMatchObject({
      kind: 'receipt',
      payment_attempt_id: paymentAttemptId,
      subject_person_id: null,
      summary_year: null,
      requested_by_person_id: dana.personId,
    });
    // Neither the audit trail nor the idempotency store keeps the secret or its hash.
    const audits = await t.db
      .selectFrom('audit_records')
      .selectAll()
      .where('target_id', '=', row.id)
      .execute();
    expect(audits.map((a) => a.action)).toEqual(['finance.open_receipt_document']);
    expect(JSON.stringify(audits)).not.toContain(secret);
    expect(JSON.stringify(audits)).not.toContain(row.token_hash);
    expect(await idempotencyStoreContains(t.db, secret)).toBe(false);
    // A replay of the request does not hand the secret out again, and makes no second link.
    const replay = await receiptLink(dana, paymentAttemptId, idempotencyKey);
    expect(replay.status).toBe(409);
    expect(replay.body).toMatchObject({
      code: 'IDEMPOTENCY_SECRET_WITHHELD',
      details: { resourceId: row.id },
    });
    const links = await t.db
      .selectFrom('money_document_links')
      .select('id')
      .where('payment_attempt_id', '=', paymentAttemptId)
      .execute();
    expect(links).toHaveLength(1);

    // The secret is the `key` of the query string, never part of the path: the access log, which
    // records the path and no query string, holds nothing that opens the document.
    expect(path).toBe(`/v1/money-documents/${row.id}.pdf?key=${secret}`);
    const logged: Array<Record<string, unknown>> = [];
    const finish: Array<() => void> = [];
    requestLogMiddleware({ log: (line: Record<string, unknown>) => logged.push(line) })(
      { originalUrl: path, method: 'GET' } as never,
      { statusCode: 200, on: (_: string, done: () => void) => finish.push(done) } as never,
      () => undefined,
    );
    finish.forEach((done) => done());
    expect(logged).toHaveLength(1);
    expect(logged[0]?.['path']).toBe('/v1/money-documents/:id.pdf');
    expect(JSON.stringify(logged)).not.toContain(secret);

    // A wrong secret, no secret, another link's secret, the stored hash and a malformed id are all
    // not found, in the JSON error contract.
    const wrong = `${secret.slice(0, 42)}${secret.endsWith('A') ? 'B' : 'A'}`;
    const other = await receiptLink(dana, paymentAttemptId);
    const base = `/v1/money-documents/${row.id}.pdf`;
    for (const attempt of [
      `${base}?key=${wrong}`,
      base,
      `${base}?key=`,
      `${base}?key=${secretOf(other.body.path as string)}`,
      `${base}?key=${row.token_hash}`,
      `${base}?key=${secret}&key=${secret}`,
      `/v1/money-documents/${newId()}.pdf?key=${secret}`,
      `/v1/money-documents/not-an-id.pdf?key=${secret}`,
      `/v1/money-documents/${secret}.pdf`,
    ]) {
      const res = await t.http.get(attempt);
      expect(res.status, attempt.replace(secret, '<secret>')).toBe(404);
      expect(res.headers['content-type']).toMatch(/json/u);
    }

    // The link works more than once while it lasts (a viewer may fetch a file twice)...
    expect((await open(path)).status).toBe(200);
    t.clock.advance(9 * MINUTE);
    expect((await open(path)).status).toBe(200);
    // ...and not after.
    t.clock.advance(MINUTE);
    const expired = await t.http.get(path);
    expect(expired.status).toBe(404);
    expect(expired.headers['content-type']).toMatch(/json/u);
  });

  it('SPK-PAY-019: the database refuses a link without a well-formed hash, with the wrong target for its kind, to another organization, and any change to one', async () => {
    const dana = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 2_500,
    });
    const insert = (over: Record<string, unknown>) =>
      t.db
        .insertInto('money_document_links')
        .values({
          id: newId(),
          organization_id: t.organizationId,
          kind: 'receipt',
          payment_attempt_id: paymentAttemptId,
          subject_person_id: null,
          summary_year: null,
          token_hash: sha256(newId()),
          requested_by_person_id: dana.personId,
          requested_by: json({ kind: 'customer' }),
          expires_at: new Date(t.clock.now().getTime() + 10 * MINUTE),
          ...over,
        } as never)
        .execute();
    await insert({});
    // The secret itself (43 characters of base64url) is not a hash: it cannot be stored by mistake.
    expect(await refusal(insert({ token_hash: 'A'.repeat(43) }))).toMatchObject({ code: '23514' });
    expect(await refusal(insert({ token_hash: sha256('x').toUpperCase() }))).toMatchObject({
      code: '23514',
    });
    const taken = sha256(newId());
    await insert({ token_hash: taken });
    expect(await refusal(insert({ token_hash: taken }))).toMatchObject({
      code: '23505',
      constraint: 'money_document_links_token_hash_key',
    });
    expect(await refusal(insert({ payment_attempt_id: null }))).toMatchObject({
      code: '23514',
      constraint: 'money_document_links_receipt',
    });
    expect(
      await refusal(insert({ subject_person_id: dana.personId, summary_year: 2025 })),
    ).toMatchObject({ code: '23514', constraint: 'money_document_links_year_summary' });
    expect(
      await refusal(
        insert({
          kind: 'year_summary',
          payment_attempt_id: null,
          subject_person_id: dana.personId,
        }),
      ),
    ).toMatchObject({ code: '23514', constraint: 'money_document_links_year_summary' });
    expect(await refusal(insert({ kind: 'statement' }))).toMatchObject({ code: '23514' });
    // Another organization's link can never point at this organization's payment or person.
    const other = await seedOrganization(t.db, { slug: `other-${newId()}` });
    expect(await refusal(insert({ organization_id: other.organizationId }))).toMatchObject({
      code: '23503',
    });
    // A link is a fact: it is not extended, re-pointed or removed.
    const first = await t.db
      .selectFrom('money_document_links')
      .select('id')
      .where('payment_attempt_id', '=', paymentAttemptId)
      .executeTakeFirstOrThrow();
    expect(
      await refusal(
        t.db
          .updateTable('money_document_links')
          .set({ expires_at: new Date(t.clock.now().getTime() + 365 * DAY) })
          .where('id', '=', first.id)
          .execute(),
      ),
    ).toHaveProperty('code');
    expect(
      await refusal(t.db.deleteFrom('money_document_links').where('id', '=', first.id).execute()),
    ).toHaveProperty('code');
  });

  it('SPK-PAY-019, SPK-PAY-008: a receipt lists the refunds of its payment, and calls only one that went through "Refunded"', async () => {
    const dana = await adult(t);
    const { paymentAttemptId } = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 10_000,
    });
    const refund = await post(t, `/v1/payments/${paymentAttemptId}/refunds`, finance.header, {
      amountMinor: 4_000,
      reason: 'Partial refund after injury',
    });
    expect(refund.status).toBe(201);
    expect(refund.body.status).toBe('succeeded');
    const link = await receiptLink(dana, paymentAttemptId);
    const text = await shown(link.body.path as string);
    const after = (label: string) => text[text.findIndex((line) => line.startsWith(label)) + 1];
    expect(text[text.indexOf('Paid') + 1]).toBe('$100.00');
    expect(text).toContain('Refunds of this payment');
    expect(after('Refunded · ')).toBe('-$40.00');
    expect(after('Paid, less refunds')).toBe('$60.00');
    // The reason staff wrote is theirs; it is not on the customer's document.
    expect(text.join('\n')).not.toContain('injury');
  });

  it("SPK-PAY-019: the yearly summary lists a person's payments and refunds of one calendar year on the facility clock, agrees with the money summary, and is authorized like it", async () => {
    const dana = await adult(t);
    const maya = await child(t, [dana]);
    const stranger = await adult(t);
    // 30 December 2025 in Los Angeles: last year's payment.
    const last = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 7_000,
    });
    // 06:30 UTC on 1 January is still 31 December 2025 in Los Angeles.
    t.clock.set('2026-01-01T06:30:00Z');
    const eve = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 1_100,
    });
    // 1 January 2026 in Los Angeles.
    t.clock.set('2026-01-01T08:30:00Z');
    const newYear = await createCapturedPaymentFixture(t, {
      payerPersonId: dana.personId,
      amountMinor: 12_000,
    });
    t.clock.set('2026-03-10T18:00:00Z');
    const leagueFee = await fee(maya, 24_050, 'Summer camp week 2');
    const paid = await post(t, `/v1/obligations/${leagueFee}/payments`, dana.header, {
      paymentMethodToken: FakePaymentTokens.succeed,
    });
    expect(paid.body.payment.status).toBe('succeeded');
    await drain(t);
    const refund = await post(
      t,
      `/v1/payments/${newYear.paymentAttemptId}/refunds`,
      finance.header,
      {
        amountMinor: 2_000,
        reason: 'Goodwill',
      },
    );
    expect(refund.body.status).toBe('succeeded');
    // Somebody else's payment is never on Dana's summary.
    await createCapturedPaymentFixture(t, {
      payerPersonId: stranger.personId,
      amountMinor: 99_900,
    });

    const link = await summaryLink(dana, dana.personId, 2026);
    expect(link.status).toBe(201);
    expect(link.body).toMatchObject({ kind: 'year_summary', fileName: 'payments-2026.pdf' });
    const text = await shown(link.body.path as string);
    const after = (label: string) => text[text.findIndex((line) => line.startsWith(label)) + 1];
    expect(text).toContain('Payment summary 2026');
    expect(text).toContain(
      'Payments received from Jan 1, 2026 to Mar 10, 2026. Dates use the America/Los_Angeles time zone.',
    );
    expect(text).toContain(`Reference ${newYear.paymentAttemptId}`);
    expect(text).toContain(`Reference ${paid.body.payment.id as string}`);
    expect(after('Mar 10, 2026 · Summer camp week 2')).toBe('$240.50');
    expect(text).not.toContain(`Reference ${last.paymentAttemptId}`);
    expect(text).not.toContain(`Reference ${eve.paymentAttemptId}`);
    expect(text[text.indexOf('Paid') + 1]).toBe('$360.50');
    expect(text[text.indexOf('Refunded') + 1]).toBe('-$20.00');
    expect(after('Paid, less refunds')).toBe('$340.50');
    expect(text.join('\n')).not.toContain('$999.00');
    expect(text.join('\n')).not.toContain('Goodwill');
    const names = [await nameOf(dana.personId), await nameOf(maya)];
    for (const person of names) expect(text.join('\n')).not.toContain(person.family);

    // The same facts as the money summary read ("Paid this year").
    const summary = await t.http.get(`/v1/people/${dana.personId}/money-summary`).set(dana.header);
    expect(summary.body.paidThisYear).toEqual([{ currency: 'USD', amountMinor: 36_050 }]);
    expect(summary.body.refundedThisYear).toEqual([{ currency: 'USD', amountMinor: 2_000 }]);

    // Last year is a finished year, with the payment made late on 31 December local time.
    const lastYear = await summaryLink(dana, dana.personId, 2025);
    const lastText = await shown(lastYear.body.path as string);
    expect(lastText).toContain(
      'Payments received from Jan 1, 2025 to Dec 31, 2025. Dates use the America/Los_Angeles time zone.',
    );
    expect(lastText).toContain(`Reference ${last.paymentAttemptId}`);
    expect(lastText).toContain(`Reference ${eve.paymentAttemptId}`);
    expect(lastText).not.toContain(`Reference ${newYear.paymentAttemptId}`);
    expect(lastText[lastText.indexOf('Paid') + 1]).toBe('$81.00');
    // A year with nothing says so; a year that has not begun is refused.
    const empty = await summaryLink(dana, dana.personId, 2024);
    expect(await shown(empty.body.path as string)).toContain(
      'No payments were received in this year.',
    );
    const future = await summaryLink(dana, dana.personId, 2027);
    expect(future.status).toBe(400);
    expect((await summaryLink(dana, dana.personId, 1999)).status).toBe(400);

    // Authorized exactly like GET /people/{id}/money-summary.
    for (const [actor, personId] of [
      [dana, dana.personId],
      [dana, maya],
      [desk, dana.personId],
      [finance, dana.personId],
      [stranger, dana.personId],
      [stranger, maya],
      [coach, dana.personId],
      [desk, newId()],
    ] as Array<[Actor, string]>) {
      const read = await t.http.get(`/v1/people/${personId}/money-summary`).set(actor.header);
      const made = await summaryLink(actor, personId, 2026);
      expect([read.status, made.status]).toEqual(read.status === 200 ? [200, 201] : [404, 404]);
    }
    expect((await summaryLink(stranger, dana.personId, 2026)).status).toBe(404);
    expect((await summaryLink(coach, dana.personId, 2026)).status).toBe(404);
    // The link row names whose money and which year, and who asked.
    const row = await t.db
      .selectFrom('money_document_links')
      .selectAll()
      .where('id', '=', link.body.id as string)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      kind: 'year_summary',
      payment_attempt_id: null,
      subject_person_id: dana.personId,
      summary_year: 2026,
      requested_by_person_id: dana.personId,
    });
  });
});
