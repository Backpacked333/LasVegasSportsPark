/**
 * The fields of an adult staff are adding (SPK-IAM-001): name, phone, email, and which contacts were
 * confirmed with the customer in person. A confirmed contact is recorded as verified, so an
 * invitation or a claim sent to it works; an unconfirmed one is kept as typed.
 */
import { CheckboxGroup, TextField } from '../../ui/FormFields';
import type { AdultDraft, ContactKind, Problems } from './new-person';

const CONFIRM_LABEL: Record<ContactKind, string> = {
  phone: 'Phone number',
  email: 'Email address',
};

export function AdultFields({
  draft,
  problems,
  onChange,
  disabled,
  withDateOfBirth = true,
}: {
  draft: AdultDraft;
  problems: Problems;
  onChange: (draft: AdultDraft) => void;
  disabled?: boolean;
  withDateOfBirth?: boolean;
}) {
  const set = (change: Partial<AdultDraft>) => {
    const next = { ...draft, ...change };
    // What was confirmed is this value: another value has not been.
    next.confirmed = next.confirmed.filter(
      (kind) => next[kind].trim() !== '' && next[kind] === draft[kind],
    );
    onChange('confirmed' in change ? { ...draft, ...change } : next);
  };
  const typed = (['phone', 'email'] as const).filter((kind) => draft[kind].trim());
  return (
    <>
      <div className="field-pair">
        <TextField
          label="First name"
          required
          value={draft.givenName}
          onChange={(givenName) => set({ givenName })}
          error={problems['givenName']}
          disabled={disabled}
        />
        <TextField
          label="Last name"
          required
          value={draft.familyName}
          onChange={(familyName) => set({ familyName })}
          error={problems['familyName']}
          disabled={disabled}
        />
      </div>
      <div className="field-pair">
        <TextField
          label="Phone number"
          type="tel"
          value={draft.phone}
          onChange={(phone) => set({ phone })}
          error={problems['phone']}
          disabled={disabled}
        />
        <TextField
          label="Email address"
          type="email"
          value={draft.email}
          onChange={(email) => set({ email })}
          error={problems['email']}
          disabled={disabled}
        />
      </div>
      {typed.length > 0 ? (
        <CheckboxGroup
          legend="Confirmed with the customer in person"
          hint="Tick what you checked with them, for example by calling the number or seeing the message arrive."
          options={typed.map((kind) => ({ value: kind, label: CONFIRM_LABEL[kind] }))}
          value={draft.confirmed}
          onChange={(confirmed) => set({ confirmed: confirmed as ContactKind[] })}
          disabled={disabled}
        />
      ) : null}
      {withDateOfBirth ? (
        <TextField
          label="Date of birth"
          type="date"
          hint="Leave empty if they did not give it."
          value={draft.dateOfBirth}
          onChange={(dateOfBirth) => set({ dateOfBirth })}
          error={problems['dateOfBirth']}
          disabled={disabled}
        />
      ) : null}
    </>
  );
}
