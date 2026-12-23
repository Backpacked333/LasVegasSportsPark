/**
 * SCR-C-01 "create or claim the Person": creating one's own adult record (SPK-IAM-001,
 * SPK-IAM-002, SPK-IAM-007).
 */
import { ApiError } from '@sportspark/api-client';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { createTestApp } from '../../../../testing/test-app';
import { pickDate } from '../../../../testing/ui';
import { apiError } from '../../__tests__/fixtures';
import { dateOfBirthRefusal, existingRecordToClaim, OwnRecordForm } from '../OwnRecordForm';

function fill(given: string, family: string, born: string) {
  fireEvent.changeText(screen.getByLabelText('First name'), given);
  fireEvent.changeText(screen.getByLabelText('Last name'), family);
  pickDate(screen, 'Date of birth', born);
}

const refusal = (code: string, details: unknown) =>
  new ApiError({
    kind: 'api',
    status: 409,
    code,
    message: 'x',
    nextAction: 'reload_current_state',
    correlationId: null,
    details,
  });

describe('OwnRecordForm', () => {
  it('SPK-IAM-002: only the API answer that names a record to claim sends the person to claim it', () => {
    const claim = { resolution: 'claim_existing_record' };
    expect(existingRecordToClaim(refusal('RESOURCE_CONFLICT', { ...claim, kind: 'phone' }))).toBe(
      'phone',
    );
    expect(existingRecordToClaim(refusal('RESOURCE_CONFLICT', { ...claim, kind: 'email' }))).toBe(
      'email',
    );
    expect(existingRecordToClaim(refusal('RESOURCE_CONFLICT', {}))).toBeNull();
    expect(existingRecordToClaim(refusal('VALIDATION_FAILED', claim))).toBeNull();
    expect(dateOfBirthRefusal(refusal('VALIDATION_FAILED', { derivedKind: 'child' }))).toBe(
      'This record is for an adult. Ask the front desk to make a record for someone younger.',
    );
    expect(dateOfBirthRefusal(refusal('VALIDATION_FAILED', null))).toBeNull();
  });

  it('validation failure: nothing is sent until every field is valid, and what was typed is kept', async () => {
    const app = createTestApp();
    render(<OwnRecordForm />, { wrapper: app.wrapper });
    fireEvent.press(screen.getByRole('button', { name: 'Create my record' }));
    expect(await screen.findByText(/Enter your first name\./)).toBeOnTheScreen();
    expect(screen.getByText(/Enter your last name\./)).toBeOnTheScreen();
    expect(screen.getByText(/Enter your date of birth\./)).toBeOnTheScreen();

    // Spaces are not a name; a date of birth cannot be in the future (the app clock's today).
    fill('   ', 'Newcomer', '2026-10-25');
    fireEvent.press(screen.getByRole('button', { name: 'Create my record' }));
    expect(screen.getByText(/Enter your first name\./)).toBeOnTheScreen();
    expect(screen.getByText(/Enter your date of birth\./)).toBeOnTheScreen();
    expect(screen.getByLabelText('Last name')).toHaveProp('value', 'Newcomer');
    expect(app.fake.requests).toHaveLength(0);
  });

  it('SPK-IAM-002: when the desk already holds a record with the verified email, nothing is created and the person is sent to claim it', async () => {
    const onUseClaimCode = jest.fn();
    const app = createTestApp({
      routes: {
        'POST /me/person': () =>
          apiError(409, 'RESOURCE_CONFLICT', {
            message: 'A record already exists.',
            details: { kind: 'email', resolution: 'claim_existing_record' },
          }),
      },
    });
    render(<OwnRecordForm onUseClaimCode={onUseClaimCode} />, { wrapper: app.wrapper });
    fill('Dana', 'Desk', '1985-04-12');
    fireEvent.press(screen.getByRole('button', { name: 'Create my record' }));
    expect(await screen.findByTestId('own-record-claim-instead')).toHaveTextContent(
      /The front desk already has a record with your verified email address\. Nothing new was created\./,
    );
    expect(screen.getByLabelText('First name')).toHaveProp('value', 'Dana');
    fireEvent.press(screen.getByRole('button', { name: 'Enter a claim code' }));
    expect(onUseClaimCode).toHaveBeenCalledTimes(1);
  });

  it('offline: the button is disabled and the input is kept', async () => {
    const app = createTestApp();
    render(<OwnRecordForm />, { wrapper: app.wrapper });
    await act(async () => undefined); // let the providers finish loading
    fill('Nora', 'Newcomer', '1990-04-23');
    act(() => app.sources.setReachable(false));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Create my record' })).toBeDisabled(),
    );
    expect(
      screen.getByText('Creating a record needs a connection. What you typed is kept.'),
    ).toBeOnTheScreen();
    expect(screen.getByLabelText('First name')).toHaveProp('value', 'Nora');
    expect(screen.getByLabelText('Date of birth')).toHaveProp('value', '1990-04-23');
    expect(app.fake.requests).toHaveLength(0);
  });
});
