import { expect } from 'vitest';
import { waitFor, type within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { FACILITY_A } from '../../../testing/test-app';

/**
 * Picks a facility in a payment or counting form. The field is there before the facilities are
 * read, so this waits for the one asked for, as a person would.
 */
export async function chooseFacility(
  user: UserEvent,
  form: ReturnType<typeof within>,
  id: string = FACILITY_A,
): Promise<void> {
  await waitFor(() =>
    expect(form.getByLabelText(/^Facility/).querySelector(`option[value="${id}"]`)).not.toBeNull(),
  );
  await user.selectOptions(form.getByLabelText(/^Facility/), id);
}
