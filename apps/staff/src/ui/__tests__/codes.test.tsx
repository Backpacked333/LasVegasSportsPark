/**
 * Tour issue 2-6 (SPK-UX-010): internal ids never read as words on staff screens. Actor labels
 * ("staff:facilities_operator+coach:01a26982") read as the role, record references as their kind,
 * and state names in a dropdown as words, through the shared helpers every screen uses.
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  actionLabel,
  actorWords,
  decisionWords,
  isStandInProvider,
  providerLabel,
  withoutCodes,
} from '../codes';
import { ErrorReference, supportReference } from '../ErrorReference';
import { SelectField } from '../FormFields';
import { RecordRef } from '../RecordRef';

describe('actorWords (tour issue 2-6)', () => {
  it('SPK-UX-010: a staff actor reads as its role, never the account reference', () => {
    expect(actorWords('staff:coach:01a26982')).toBe('Coach');
    expect(actorWords('staff:facilities_operator+general_manager+scheduler:01a26982')).toBe(
      'Facilities operator and 2 other roles',
    );
    expect(actorWords('staff:facilities_operator+coach:01a26982')).not.toMatch(/01a26982/);
  });

  it('a customer, an import and a platform job read in words; a recorded display name stays', () => {
    expect(actorWords('customer:01a26982')).toBe('A customer');
    expect(actorWords('migration.import:0192f1a0-0000-7000-8000-000000000001')).toBe('Data import');
    expect(actorWords('kernel.outbox_dispatcher')).toBe('The system');
    expect(actorWords('system')).toBe('The system');
    expect(actorWords('Front desk')).toBe('Front desk');
    expect(actorWords('')).toBe('Not recorded');
  });
});

describe('record references and state names (tour issue 2-6)', () => {
  it('a record reference shows its kind in words and keeps the id off the screen', () => {
    render(<RecordRef type="enrollment" id="01a26982-0000-7000-8000-000000000001" />);
    const ref = screen.getByText('Enrollment');
    expect(ref).toHaveAttribute('data-record-id', '01a26982-0000-7000-8000-000000000001');
    expect(screen.queryByText(/01a26982/)).toBeNull();
  });

  it('a state name offered in a dropdown reads as words ("awaiting staff", never "awaiting_staff")', () => {
    render(
      <SelectField
        label="Status"
        value=""
        onChange={() => undefined}
        placeholder="All statuses"
        options={[
          { value: 'awaiting_staff', label: 'awaiting_staff' },
          { value: 'in_progress', label: 'in_progress' },
        ]}
      />,
    );
    expect(screen.getByRole('option', { name: 'awaiting staff' })).toHaveValue('awaiting_staff');
    expect(screen.getByRole('option', { name: 'in progress' })).toBeInTheDocument();
    expect(screen.queryByText('awaiting_staff')).toBeNull();
  });
});

describe('plain words for codes, actions, decisions and providers (walkthrough wording)', () => {
  it('SPK-UX-010: a refusal shows a short reference for support, never its error code', () => {
    render(
      <ErrorReference
        error={{ code: 'ACCESS_DENIED', correlationId: 'corr-0192f1a0-62826f0a' }}
        detail="CAPABILITY_DISABLED"
      />,
    );
    const reference = screen.getByText('Reference for support: 62826F0A');
    expect(reference).toHaveAttribute('data-error-code', 'ACCESS_DENIED');
    expect(reference).toHaveAttribute('data-error-detail', 'CAPABILITY_DISABLED');
    expect(reference).toHaveAttribute('data-correlation-id', 'corr-0192f1a0-62826f0a');
    expect(reference).not.toHaveTextContent(/ACCESS_DENIED|CAPABILITY_DISABLED/);
    expect(supportReference('test-correlation-id')).toBe('LATIONID');
  });

  it('an audit action reads as words, never its id', () => {
    expect(actionLabel('core.manage_capabilities.enable')).toBe('Turn a capability on');
    expect(actionLabel('identity.manage_staff_membership')).toBe('Manage staff membership');
  });

  it('a decision is named by its subject, and an unknown one says it is not made yet', () => {
    expect(decisionWords('DEC-019')).toBe('the decision on the payment processor');
    expect(decisionWords('DEC-999')).toBe('a decision that has not been made yet');
  });

  it('requirement and decision codes are taken out of text written for people', () => {
    expect(withoutCodes('Rentals are off (DEC-076).')).toBe('Rentals are off.');
    expect(withoutCodes('Utilization MET-070 by week')).toBe('Utilization by week');
  });

  it('§5.2: test adapters read as a provider (test), never their adapter name', () => {
    expect(providerLabel('fake-payments')).toBe('Payment provider (test)');
    expect(providerLabel('FakePaymentProvider')).toBe('Payment provider (test)');
    expect(providerLabel('fake-loyalty-points')).toBe('Loyalty points provider (test)');
    expect(providerLabel(null)).toBe('Not recorded');
  });

  it('§5.2: a selected payment provider is named as the operator knows it, and is no stand-in', () => {
    expect(providerLabel('stripe')).toBe('Stripe');
    expect(isStandInProvider('stripe')).toBe(false);
    expect([isStandInProvider('none'), isStandInProvider('fake-payments')]).toEqual([true, true]);
  });
});
