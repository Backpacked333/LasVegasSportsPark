import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAcknowledgmentFixture,
  createPolicyVersionFixture,
  createProgramFixture,
} from '../../modules/catalog';
import {
  addRosterMemberFixture,
  createSeasonFixture,
  createTeamEntryFixture,
} from '../../modules/competition';
import { offering } from '../../modules/enrollment/__tests__/support';
import { createEnrollmentFixture } from '../../modules/enrollment/testing/enrollment-fixtures';
import { createObligationFixture } from '../../modules/finance/testing/finance-fixtures';
import type { TestApp } from '../../testing';
import { adult, child, get, journeyApp, ok, post, staff, type Actor } from './support';

/**
 * §4.14, SPK-IAM-003: a copy of somebody's data holds what they may read themselves. Two parents
 * look after one child; one of them asks. On the assembled application, over HTTP.
 */
describe('a copy of the data one parent asks for (assembled application)', () => {
  let t: TestApp;
  let manager: Actor;
  let support: Actor;
  let coach: Actor;
  let asking: Actor;
  let other: Actor;
  let kid: string;
  let teamEntryId: string;

  beforeAll(async () => {
    t = await journeyApp({
      clockStart: '2026-11-02T15:00:00Z',
      capabilities: ['coach_messaging', 'contact_log', 'youth_progression'],
    });
    manager = await staff(t, ['general_manager']);
    support = await staff(t, ['support_operator']);
    coach = await adult(t);
    asking = await adult(t);
    other = await adult(t);
    kid = await child(t, [asking, other]);
    const season = await createSeasonFixture(t, {});
    const team = await createTeamEntryFixture(t, {
      seasonId: season.seasonId,
      captainPersonId: coach.personId,
      teamName: 'Desert Hares',
    });
    teamEntryId = team.teamEntryId;
    await addRosterMemberFixture(t, { teamEntryId, personId: kid });
  });
  afterAll(async () => {
    await t?.close();
  });

  const writeToCoach = async (from: Actor, words: string, answer: string) => {
    const thread = await ok<{ id: string }>(
      post(t, '/v1/message-threads', from.header, {
        kind: 'direct',
        contextType: 'team_entry',
        contextId: teamEntryId,
        subjectPersonId: kid,
      }),
    );
    const path = `/v1/message-threads/${thread.id}/messages`;
    await ok(post(t, path, from.header, { body: words }), 201);
    await ok(post(t, path, coach.header, { body: answer }), 201);
  };
  const copyFor = async (body: object) => {
    const asked = await ok<{ id: string }>(
      post(t, '/v1/me/privacy-requests', asking.header, { kind: 'export', ...body }),
      201,
    );
    await ok(post(t, `/v1/privacy-requests/${asked.id}/start`, manager.header, {}));
    const copy = await ok<{ sections: unknown[] }>(
      get(t, `/v1/privacy-requests/${asked.id}/data`, manager.header),
    );
    await ok(
      post(t, `/v1/privacy-requests/${asked.id}/complete`, manager.header, { answer: 'Done.' }),
    );
    return JSON.stringify(copy.sections);
  };

  it("SPK-IAM-003: it holds the asking parent's own words, not the other parent's or the staff's", async () => {
    await writeToCoach(asking, 'Hers: late on Friday', 'To her: no problem');
    await writeToCoach(other, 'His: please do not tell her we move', 'To him: understood');
    for (const [who, words] of [
      [asking, 'Hers: where is the jacket'],
      [other, 'His: I worry about the weekends with her'],
    ] as const) {
      await ok(
        post(t, '/v1/me/support-requests', who.header, {
          category: 'other',
          title: words,
          description: words,
          subjectPersonId: kid,
        }),
        201,
      );
    }
    await ok(
      post(t, '/v1/cases', support.header, {
        category: 'access',
        title: 'Staff: the two parents disagree',
        description: 'Staff: he says she forgets pickups',
        subjectPersonId: kid,
      }),
      201,
    );
    // The other parent reads none of it in the app; neither does the copy.
    const text = await copyFor({});
    expect(text).toContain('Hers: late on Friday');
    expect(text).toContain('To her: no problem');
    expect(text).toContain('Hers: where is the jacket');
    expect(text).not.toContain('His:');
    expect(text).not.toContain('To him:');
    expect(text).not.toContain('Staff:');
  });

  it('§4.14: a copy about the child alone holds what the asking parent wrote about the child', async () => {
    const text = await copyFor({ childPersonId: kid });
    expect(text).toContain('Hers: late on Friday');
    expect(text).toContain('Hers: where is the jacket');
    expect(text).not.toContain('His:');
    expect(text).not.toContain('Staff:');
  });

  it('SPK-YOUTH-005: only the coaching notes a family was shown are in it', async () => {
    const author = await staff(t, ['program_manager']);
    const reviewer = await staff(t, ['program_manager']);
    const programId = await createProgramFixture(t, {
      ageBand: { minAgeYears: 5, maxAgeYears: 12 },
    });
    const { offeringId } = await offering(t, { kind: 'term', programId, basePriceMinor: 0 });
    await createEnrollmentFixture(t, {
      offeringId,
      participantPersonId: kid,
      status: 'confirmed',
    });
    const template = await ok<{ id: string; revision: number }>(
      post(t, '/v1/assessment-templates', author.header, {
        programId,
        name: 'Ball skills',
        skillAreas: [{ key: 'passing', label: 'Passing' }],
        scale: { kind: 'ordinal', levels: ['Emerging', 'Secure'] },
      }),
      201,
    );
    await ok(
      post(t, `/v1/assessment-templates/${template.id}/approve`, author.header, {
        expectedRevision: template.revision,
      }),
    );
    const note = (visibility: 'family' | 'staff_only', comments: string) =>
      ok<{ id: string; revision: number }>(
        post(t, '/v1/assessments', author.header, {
          templateId: template.id,
          participantPersonId: kid,
          offeringId,
          skillAreaKey: 'passing',
          observedOn: '2026-11-01',
          scaleValue: 1,
          visibility,
          comments,
        }),
        201,
      );
    const shown = await note('family', 'Shown: a great first touch');
    await note('family', 'Draft: not read by anybody yet');
    await note('staff_only', 'Inside: talk about moving her down');
    const submitted = await ok<{ revision: number }>(
      post(t, `/v1/assessments/${shown.id}/submit`, author.header, {
        expectedRevision: shown.revision,
      }),
    );
    await ok(
      post(t, `/v1/assessments/${shown.id}/review`, reviewer.header, {
        decision: 'approve',
        expectedRevision: submitted.revision,
      }),
    );
    const text = await copyFor({ childPersonId: kid });
    expect(text).toContain('Shown: a great first touch');
    expect(text).not.toContain('Draft:');
    expect(text).not.toContain('Inside:');
  });

  it('§4.14, SPK-PAY-012: it says what was given back, not only what was paid, and names the waiver that was signed', async () => {
    const finance = await staff(t, ['finance_operator']);
    const obligationId = await createObligationFixture(t, {
      debtorPersonId: asking.personId,
      amountMinor: 16_000,
    });
    const paid = await ok<{ id: string }>(
      post(t, '/v1/cash-tenders', finance.header, {
        obligationId,
        facilityId: t.facilityId,
        tenderKind: 'cash',
        amountMinor: 16_000,
        currency: 'USD',
        evidence: { reference: 'Drawer 1' },
      }),
      201,
    );
    await ok(
      post(t, `/v1/cash-tenders/${paid.id}/refunds`, finance.header, {
        amountMinor: 12_000,
        evidence: { reference: 'Slip 7' },
        reason: 'Inside: she complained twice',
      }),
      201,
    );
    await createAcknowledgmentFixture(t, {
      subjectPersonId: kid,
      signedByPersonId: asking.personId,
      policyVersionId: await createPolicyVersionFixture(t, {
        kind: 'waiver',
        title: 'Participation waiver',
      }),
    });
    const text = await copyFor({});
    expect(text).toContain('Desk payments returned or corrected');
    expect(text).toMatch(/"amountMinor":12000[^}]*"what":"Money given back"/);
    expect(text).toContain('"waiver":"Participation waiver"');
    // What staff wrote for themselves about it is not hers to read in the app, nor here.
    expect(text).not.toContain('Inside:');
  });

  it("§4.7: a deletion waits for the person's open question about a child who stays", async () => {
    const asked = await ok<{ id: string }>(
      post(t, '/v1/me/privacy-requests', asking.header, { kind: 'delete' }),
      201,
    );
    const started = await ok<{ blockers: { code: string }[] }>(
      post(t, `/v1/privacy-requests/${asked.id}/start`, manager.header, {}),
    );
    expect(started.blockers.map((b) => b.code)).toEqual(['CASE_OPEN']);
  });
});
