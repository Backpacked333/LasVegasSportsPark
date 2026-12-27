/**
 * SCR-S-20 corrections and claim codes on the person record (SPK-IAM-001, SPK-IAM-002, §4.9,
 * §4.14): details are corrected with the revision and a reason, a phone or email is added, a contact
 * is confirmed in person, and a claim code is given, shown once, and withdrawn.
 */
import { apiErrorBody, fakeResponse, type FakeHandler } from '@sportspark/api-client/testing';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { createTestApp, mePermissions } from '../../../testing/test-app';
import { CHILD_ID, PERSON_ID, authority, person, timeline } from './fixtures';

const DESK = mePermissions({
  actions: [
    'identity.update_person',
    'identity.add_contact_point',
    'identity.issue_claim',
    'identity.revoke_claim',
    'identity.read_authority',
  ],
});

const PHONE = {
  id: 'cp-phone',
  personId: PERSON_ID,
  kind: 'phone',
  value: '+17025550111',
  isPrimary: true,
  verifiedAt: null,
  createdAt: '2026-10-24T12:00:00.000Z',
};

function desk(over: Record<string, FakeHandler> = {}) {
  return createTestApp({
    routes: {
      'GET /me/permissions': DESK,
      'GET /people/{id}': { status: 200, body: person() },
      'GET /people/{id}/authority': { status: 200, body: authority() },
      'GET /customers/{personId}/timeline': { status: 200, body: timeline() },
      ...over,
    },
  });
}
const sent = (app: ReturnType<typeof createTestApp>, method: string, route: string) =>
  app.fake.requests.filter((r) => r.method === method && r.route === route);

describe('SCR-S-20 corrections at the desk', () => {
  it('SPK-IAM-001, §4.9: sends only what changed, with the revision and the reason', async () => {
    const user = userEvent.setup();
    const app = desk({ 'PATCH /people/{id}': { status: 200, body: person() } });
    render(app.at(`/people/${PERSON_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Edit details' }));
    const form = screen.getByRole('form', { name: 'Edit details' });
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    expect(within(form).getByText('Nothing is changed yet.')).toBeInTheDocument();
    expect(sent(app, 'PATCH', '/people/{id}')).toHaveLength(0);
    const last = within(form).getByLabelText(/^Last name/);
    await user.clear(last);
    await user.type(last, 'Riviera');
    await user.type(within(form).getByLabelText(/^Why it is changed/), 'misspelled');
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Details saved.')).toBeInTheDocument();
    expect(sent(app, 'PATCH', '/people/{id}')[0]?.body).toEqual({
      familyName: 'Riviera',
      reason: 'misspelled',
      expectedRevision: 3,
    });
  });

  it('§4.9: a record changed meanwhile is reloaded, and what was typed stays', async () => {
    const user = userEvent.setup();
    let revision = 3;
    const app = desk({
      'GET /people/{id}': () => fakeResponse(200, person(PERSON_ID, { revision })),
      'PATCH /people/{id}': () => {
        if (revision === 3) {
          revision = 4;
          return fakeResponse(
            409,
            apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' }),
          );
        }
        return fakeResponse(200, person());
      },
    });
    render(app.at(`/people/${PERSON_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Edit details' }));
    const form = screen.getByRole('form', { name: 'Edit details' });
    await user.clear(within(form).getByLabelText(/^First name/));
    await user.type(within(form).getByLabelText(/^First name/), 'Alexa');
    await user.type(within(form).getByLabelText(/^Why it is changed/), 'legal name');
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    await user.click(await within(form).findByRole('button', { name: /Reload/ }));
    expect(within(form).getByLabelText(/^First name/)).toHaveValue('Alexa');
    await screen.findByText('4');
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Details saved.')).toBeInTheDocument();
    expect(sent(app, 'PATCH', '/people/{id}').map((r) => r.body)).toMatchObject([
      { expectedRevision: 3 },
      { expectedRevision: 4 },
    ]);
  });

  it('§4.9: after a reload, a field someone else corrected meanwhile is not put back', async () => {
    const user = userEvent.setup();
    let onRecord = person(PERSON_ID, { revision: 3 });
    const app = desk({
      'GET /people/{id}': () => fakeResponse(200, onRecord),
      'PATCH /people/{id}': (req) => {
        if ((req.body as { expectedRevision: number }).expectedRevision === 3) {
          onRecord = person(PERSON_ID, { revision: 4, familyName: 'Rivera-Cole' });
          return fakeResponse(
            409,
            apiErrorBody('STALE_REVISION', { nextAction: 'reload_and_retry' }),
          );
        }
        return fakeResponse(200, onRecord);
      },
    });
    render(app.at(`/people/${PERSON_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Edit details' }));
    const form = screen.getByRole('form', { name: 'Edit details' });
    await user.clear(within(form).getByLabelText(/^First name/));
    await user.type(within(form).getByLabelText(/^First name/), 'Alexa');
    await user.type(within(form).getByLabelText(/^Why it is changed/), 'legal name');
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    await user.click(await within(form).findByRole('button', { name: /Reload/ }));
    // The other correction is shown, and the typed first name stays.
    expect(await within(form).findByDisplayValue('Rivera-Cole')).toBeInTheDocument();
    expect(within(form).getByLabelText(/^First name/)).toHaveValue('Alexa');
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Details saved.')).toBeInTheDocument();
    expect(sent(app, 'PATCH', '/people/{id}')[1]?.body).toEqual({
      givenName: 'Alexa',
      reason: 'legal name',
      expectedRevision: 4,
    });
  });

  it('§4.14: a child’s family name and date of birth are not shown in the form, and are sent only when filled in', async () => {
    const user = userEvent.setup();
    const app = desk({
      'GET /people/{id}': {
        status: 200,
        body: person(CHILD_ID, {
          kind: 'child',
          givenName: 'Mia',
          dateOfBirth: null,
          contactPoints: [],
        }),
      },
      'PATCH /people/{id}': { status: 200, body: person(CHILD_ID) },
    });
    render(app.at(`/people/${CHILD_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Edit details' }));
    const form = screen.getByRole('form', { name: 'Edit details' });
    expect(within(form).getByLabelText(/^Last name/)).toHaveValue('');
    expect(within(form).getByLabelText(/^Date of birth/)).toHaveValue('');
    await user.type(within(form).getByLabelText(/^Date of birth/), '2017-05-04');
    await user.type(within(form).getByLabelText(/^Why it is changed/), 'was missing');
    await user.click(within(form).getByRole('button', { name: 'Save details' }));
    expect(await screen.findByText('Details saved.')).toBeInTheDocument();
    expect(sent(app, 'PATCH', '/people/{id}')[0]?.body).toEqual({
      dateOfBirth: '2017-05-04',
      reason: 'was missing',
      expectedRevision: 3,
    });
    // A child is reached through their parent: no contact is added to a child here.
    expect(screen.queryByRole('button', { name: 'Add phone or email' })).toBeNull();
  });

  it('SPK-IAM-002: adds an email, and records a phone as confirmed with the customer in person', async () => {
    const user = userEvent.setup();
    const app = desk({
      'GET /people/{id}': { status: 200, body: person(PERSON_ID, { contactPoints: [PHONE] }) },
      'POST /people/{id}/contact-points': { status: 201, body: PHONE },
    });
    render(app.at(`/people/${PERSON_ID}`));
    await user.click(
      await screen.findByRole('button', {
        name: 'Confirmed with the customer: phone +17025550111',
      }),
    );
    await user.click(screen.getByRole('button', { name: 'Record as confirmed' }));
    expect(await screen.findByText('Recorded as confirmed: +17025550111.')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Add phone or email' }));
    const form = screen.getByRole('form', { name: 'Add phone or email' });
    await user.selectOptions(within(form).getByLabelText('Kind of contact'), 'email');
    await user.type(within(form).getByLabelText(/^Email address/), 'alex');
    await user.click(within(form).getByRole('button', { name: 'Save contact' }));
    expect(within(form).getByText(/Enter a full email address/)).toBeInTheDocument();
    await user.type(within(form).getByLabelText(/^Email address/), '@example.test');
    await user.click(
      within(form).getByRole('checkbox', { name: 'Confirmed with the customer in person' }),
    );
    await user.click(within(form).getByRole('button', { name: 'Save contact' }));
    expect(await screen.findByText('The email address is saved.')).toBeInTheDocument();
    expect(sent(app, 'POST', '/people/{id}/contact-points').map((r) => r.body)).toEqual([
      {
        kind: 'phone',
        value: '+17025550111',
        isPrimary: true,
        verified: true,
        reason: 'Confirmed with the customer in person',
      },
      {
        kind: 'email',
        value: 'alex@example.test',
        isPrimary: true,
        verified: true,
        reason: 'Confirmed with the customer in person',
      },
    ]);
  });

  it('SPK-IAM-002: a guardian’s claim code for a child carries the chosen permissions and the parent’s contact', async () => {
    const user = userEvent.setup();
    const app = desk({
      'GET /people/{id}': {
        status: 200,
        body: person(CHILD_ID, { kind: 'child', givenName: 'Mia', contactPoints: [] }),
      },
      'GET /people/{id}/authority': { status: 200, body: authority({ claims: [] }) },
      'POST /people/{id}/claims': {
        status: 201,
        body: {
          id: 'claim-2',
          subjectPersonId: CHILD_ID,
          kind: 'guardian',
          requestedPermissions: ['view', 'pay'],
          status: 'pending',
          expiresAt: '2026-10-31T12:00:00.000Z',
          acceptedAt: null,
          acceptedByPersonId: null,
          revokedAt: null,
          revision: 1,
          createdAt: '2026-10-24T12:00:00.000Z',
          token: 'guardian-code-0123456789abcdef',
          emailDelivery: 'not_sent',
          emailedTo: null,
        },
      },
    });
    render(app.at(`/people/${CHILD_ID}`));
    await user.click(await screen.findByRole('button', { name: 'Give a claim code' }));
    const form = screen.getByRole('form', { name: 'Give a claim code for Mia' });
    // DEC-075: while nobody checks who collects a child, the form does not ask.
    expect(within(form).queryByRole('checkbox', { name: 'Take them home afterwards' })).toBeNull();
    await user.click(within(form).getByRole('checkbox', { name: 'Sign forms for them' }));
    await user.click(within(form).getByRole('button', { name: 'Make the code' }));
    expect(within(form).getByText(/Enter a full phone number/)).toBeInTheDocument();
    await user.type(within(form).getByLabelText(/^Their phone number/), '702-555-0100');
    await user.click(within(form).getByRole('button', { name: 'Make the code' }));
    expect(await screen.findByTestId('one-time-code')).toHaveTextContent(
      'guardian-code-0123456789abcdef',
    );
    expect(sent(app, 'POST', '/people/{id}/claims')[0]?.body).toEqual({
      expiresInHours: 168,
      kind: 'guardian',
      requestedPermissions: ['view', 'register', 'pay', 'receive_messages'],
      recipientContact: { kind: 'phone', value: '+17025550100' },
    });
  });

  it('SPK-IAM-002: lists an open code without the code itself, and withdraws it with a reason', async () => {
    const user = userEvent.setup();
    const claim = {
      id: '0192f1a0-0000-7000-8000-000000000c01',
      kind: 'self',
      status: 'pending',
      effectiveStatus: 'pending',
      expiresAt: '2026-10-31T12:00:00.000Z',
      createdAt: '2026-10-24T12:00:00.000Z',
      recipientHint: null,
      requestedPermissions: [],
      issuedBy: { personId: PERSON_ID, displayName: 'Robin Vega' },
      emailDelivery: 'sent',
      emailedTo: 'r***@example.test',
      revision: 1,
    };
    const app = desk({
      'GET /people/{id}/authority': { status: 200, body: authority({ claims: [claim] }) },
      'POST /claims/{id}/revoke': { status: 200, body: { ...claim, status: 'revoked' } },
      'POST /claims/{id}/email': {
        status: 200,
        body: { emailDelivery: 'queued', emailedTo: 'r***@example.test' },
      },
    });
    render(app.at(`/people/${PERSON_ID}`));
    const list = await screen.findByRole('list', { name: 'Claims' });
    expect(within(list).getByText(/by Robin Vega/)).toBeInTheDocument();
    expect(within(list).getByText('Email: emailed to r***@example.test')).toBeInTheDocument();
    await user.click(
      within(list).getByRole('button', { name: 'Send the email to r***@example.test again' }),
    );
    expect(await within(list).findByText(/What the earlier email holds/)).toBeInTheDocument();
    await user.click(within(list).getByRole('button', { name: /^Withdraw the code issued/ }));
    await user.click(within(list).getByRole('button', { name: 'Withdraw the code' }));
    expect(within(list).getByText(/Say why/)).toBeInTheDocument();
    await user.type(within(list).getByLabelText(/^Why it is withdrawn/), 'paper lost');
    await user.click(within(list).getByRole('button', { name: 'Withdraw the code' }));
    expect(sent(app, 'POST', '/claims/{id}/revoke')[0]?.body).toEqual({
      reason: 'paper lost',
      expectedRevision: 1,
    });
  });

  it('SPK-IAM-002: an adult with an account is offered no claim code; a reader is offered no change', async () => {
    const linked = desk({
      'GET /people/{id}/authority': {
        status: 200,
        body: authority({ accountLinked: true, claims: [] }),
      },
    });
    const { unmount } = render(linked.at(`/people/${PERSON_ID}`));
    expect(await screen.findByText(/An active login account/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Give a claim code' })).toBeNull();
    unmount();
    const reader = desk({
      'GET /me/permissions': mePermissions({ actions: ['identity.read_authority'] }),
    });
    render(reader.at(`/people/${PERSON_ID}`));
    expect(await screen.findByText(/No login account represents this person/)).toBeInTheDocument();
    for (const name of ['Edit details', 'Add phone or email', 'Give a claim code']) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });
});
