import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestApp } from '../../../testing';
import { SupportModule } from '../../support';
import {
  adult,
  basketFor,
  drain,
  financeTestApp,
  offering,
  post,
  quoteFor,
  staff,
  type Actor,
} from './support';

/**
 * SPK-SUPPORT-002, SPK-PAY-008, SPK-PAY-009: what the page of a family's refund request sends, in
 * its order, against the real API: cancel the place, give the money back, settle the request. The
 * family is told what the page says it is told, and nothing else.
 */
describe('a refund request for a place paid at the desk', () => {
  let t: TestApp;
  let desk: Actor;
  let manager: Actor;

  beforeAll(async () => {
    t = await financeTestApp({ env: { PAYMENT_PROVIDER: 'none' }, imports: [SupportModule] });
    desk = await staff(t, ['front_desk']);
    manager = await staff(t, ['general_manager']);
  });
  afterAll(async () => {
    await t.close();
  });

  const get = (path: string, actor: Actor, query: object = {}) =>
    t.http.get(path).set(actor.header).query(query);

  /** A place paid at the desk, whose family asked for its money back and whose place is canceled. */
  async function canceledPlace(tenderKind: 'cash' | 'check' | 'external_terminal') {
    const parent = await adult(t);
    const { basketId, body } = await basketFor(t, parent, [
      await offering(t, { basePriceMinor: 12_500 }),
    ]);
    const enrollmentId = (body['lines'] as Array<{ enrollmentId: string }>)[0]!.enrollmentId;
    const checkout = await post(t, '/v1/registration-checkouts', desk.header, {
      quoteId: (await quoteFor(t, desk, basketId)).id,
      payment: {
        method: 'cash',
        tenderKind,
        facilityId: t.facilityId,
        evidence: { reference: 'R-1' },
      },
    });
    expect(checkout.body.status, JSON.stringify(checkout.body)).toBe('completed');
    await drain(t);
    const asked = await post(t, '/v1/me/support-requests', parent.header, {
      category: 'payment',
      title: 'Cancel the class',
      description: 'Please cancel the class.',
      relatedRecords: [{ type: 'enrollment', id: enrollmentId }],
    });
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const enrollment = await get(`/v1/enrollments/${enrollmentId}`, manager);
    const preview = await get(`/v1/enrollments/${enrollmentId}/cancellation-preview`, manager);
    const { kind, amountMinor, currency } = preview.body.financialConsequence;
    const canceled = await post(t, `/v1/enrollments/${enrollmentId}/cancel`, manager.header, {
      expectedRevision: enrollment.body.revision,
      acceptedConsequence: { kind, amountMinor, currency },
      reason: 'The family asked',
    });
    expect(canceled.status, JSON.stringify(canceled.body)).toBe(200);
    await drain(t);
    return {
      parent,
      caseId: asked.body.id as string,
      enrollmentId,
      orderId: checkout.body.orderId as string,
    };
  }

  const resolve = async (caseId: string, kind: string, summary: string) =>
    post(t, `/v1/cases/${caseId}/transition`, manager.header, {
      event: 'resolve',
      expectedRevision: (await get(`/v1/cases/${caseId}`, manager)).body.revision,
      resolution: { kind, summary },
    });

  const noticesOf = async (person: Actor) => {
    await drain(t);
    return t.db
      .selectFrom('notifications as n')
      .innerJoin('notification_recipients as r', 'r.notification_id', 'n.id')
      .select(['n.title', 'n.body'])
      .where('r.person_id', '=', person.personId)
      .execute();
  };

  it.each(['cash', 'check', 'external_terminal'] as const)(
    'SPK-PAY-008, SPK-COMMS-002: money given back (%s) is told in a message, and the request is settled as an answer, never as an action on it',
    async (tenderKind) => {
      const { parent, caseId, enrollmentId, orderId } = await canceledPlace(tenderKind);
      const tender = (await get('/v1/cash-tenders', manager, { orderId })).body.items[0];
      const returned = await post(t, `/v1/cash-tenders/${tender.id}/refunds`, manager.header, {
        amountMinor: 12_500,
        from: 'payment',
        facilityId: t.facilityId,
        evidence: { reference: 'S-1' },
        settlesEnrollmentId: enrollmentId,
        reason: 'Refund as the cancellation policy allows',
      });
      expect(returned.status, JSON.stringify(returned.body)).toBe(201);
      expect(await noticesOf(parent)).toContainEqual({
        title: 'Your refund was made',
        body: expect.stringContaining('The front desk gave back $125.00 of your '),
      });

      // SPK-SUPPORT-003: nothing on the request proves an action, so it cannot end as one.
      const refused = await resolve(caseId, 'action_taken', '$125.00 was given back.');
      expect(refused.status).toBe(409);
      expect(refused.body.details.code).toBe('ACTION_REQUIRED');
      const settled = await resolve(caseId, 'information_provided', '$125.00 was given back.');
      expect(settled.status, JSON.stringify(settled.body)).toBe(200);
      const read = await get(`/v1/me/cases/${caseId}`, parent);
      expect(read.body.status).toBe('resolved');
      // The request says that it is settled, never what was given back.
      expect(JSON.stringify(read.body)).not.toContain('125');
    },
  );

  it('SPK-PAY-009: a credit is on the family’s list and no message says so, while finance’s item about the place stays until somebody settles it', async () => {
    const { parent, enrollmentId } = await canceledPlace('cash');
    const before = await noticesOf(parent);
    const credit = await post(t, '/v1/credits', manager.header, {
      ownerPersonId: parent.personId,
      amountMinor: 12_500,
      currency: 'USD',
      permittedUses: ['registration', 'obligation'],
      sourceKind: 'adjustment',
      reason: 'Credit for a canceled place',
    });
    expect(credit.status, JSON.stringify(credit.body)).toBe(201);
    expect(await noticesOf(parent)).toEqual(before);
    const summary = await get(`/v1/people/${parent.personId}/money-summary`, parent);
    expect(summary.body.creditsAvailable).toEqual([{ amountMinor: 12_500, currency: 'USD' }]);

    const items = async () =>
      (
        await get('/v1/exceptions', manager, {
          affectedType: 'enrollment',
          affectedId: enrollmentId,
          categories: 'enrollment.cancellation_consequence_pending',
        })
      ).body.items as Array<{ id: string; status: string; revision: number }>;
    const [item] = await items();
    expect(item).toMatchObject({ status: 'open' });
    const done = await post(t, `/v1/exceptions/${item!.id}/resolve`, manager.header, {
      expectedRevision: item!.revision,
      reason: 'Family credit of $125.00 issued on the family’s request.',
    });
    expect(done.body, JSON.stringify(done.body)).toMatchObject({ status: 'resolved' });
    // The list holds what is still to do.
    expect(await items()).toEqual([]);
  });
});
