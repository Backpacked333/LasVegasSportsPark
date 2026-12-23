/**
 * How money was taken at the desk (SPK-PAY-012): cash, a check, or a card on the complex's own
 * card terminal, at one facility. Every desk form that records money uses these fields, so the
 * drawer count per kind (SPK-PAY-011) starts from the same three words everywhere.
 *
 * The kind is always chosen, never assumed: a wrong kind is a wrong drawer. A check needs its
 * number and a terminal payment its slip number, because that is how the money is found again;
 * cash may name a paper receipt.
 */
import type { Schema } from '@sportspark/api-client';
import { useId, useState } from 'react';
import { useOperatingFacility } from '../operations/context';
import { useFacilities } from './facilities';
import { SelectField, TextArea, TextField } from './fields';
import { TENDER_KIND } from './labels';

export type TenderKind = Schema<'CashTenderKind'>;

/** What the record says for cash without a paper receipt number. */
export const CASH_REFERENCE = 'Cash at the front desk';

const NUMBER: Record<TenderKind, { label: string; hint: string; missing: string | null }> = {
  cash: {
    label: 'Receipt number',
    hint: 'Only if you wrote a paper receipt.',
    missing: null,
  },
  check: {
    label: 'Check number',
    hint: 'The number printed on the check.',
    missing: 'Enter the check number.',
  },
  external_terminal: {
    label: 'Terminal slip number',
    hint: 'The approval or receipt number on the slip the terminal printed.',
    missing: 'Enter the number on the terminal slip.',
  },
};

export interface TenderRequest {
  tenderKind: TenderKind;
  facilityId: string;
  evidence: { reference: string; notes?: string };
}

/**
 * The draft of one tender. `preferredFacilityId` (where a reservation is to be paid) comes before
 * the facility the viewer works in.
 */
export function useTender(preferredFacilityId?: string | null) {
  const { facilities } = useFacilities();
  const operating = useOperatingFacility();
  const [kind, setKind] = useState<TenderKind | ''>('');
  const [chosenFacilityId, setFacilityId] = useState('');
  const [reference, setReference] = useState('');
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<{ kind?: string; facility?: string; reference?: string }>(
    {},
  );
  const known = (id: string | null | undefined) =>
    id && facilities.some((f) => f.id === id) ? id : '';
  const facilityId =
    chosenFacilityId ||
    known(preferredFacilityId) ||
    known(operating.facilityId) ||
    (facilities.length === 1 ? (facilities[0]?.id ?? '') : '');

  /** The request part, or null after showing what is missing. */
  const check = (): TenderRequest | null => {
    const next: typeof errors = {};
    if (!kind) next.kind = 'Choose how the money was taken.';
    if (!facilityId.trim()) next.facility = 'Choose the facility where it was taken.';
    if (kind && !reference.trim() && NUMBER[kind].missing) next.reference = NUMBER[kind].missing;
    setErrors(next);
    if (!kind || Object.keys(next).length > 0) return null;
    return {
      tenderKind: kind,
      facilityId: facilityId.trim(),
      evidence: {
        reference: reference.trim() || CASH_REFERENCE,
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      },
    };
  };
  const clear = () => {
    setKind('');
    setReference('');
    setNotes('');
    setErrors({});
  };
  return {
    kind,
    setKind,
    facilityId,
    setFacilityId,
    reference,
    setReference,
    notes,
    setNotes,
    errors,
    facilities,
    check,
    clear,
  };
}

export type Tender = ReturnType<typeof useTender>;

/** The three ways to pay as one row of large buttons, for the front desk tablet. */
function TenderKindButtons({ tender }: { tender: Tender }) {
  const name = useId();
  const { errors } = tender;
  return (
    <fieldset
      className="rf-tender-kinds"
      aria-describedby={errors.kind ? `${name}-error` : undefined}
    >
      <legend>Payment method</legend>
      <div className="rf-tender-row">
        {Object.entries(TENDER_KIND).map(([value, label]) => (
          <label key={value} data-chosen={tender.kind === value || undefined}>
            <input
              type="radio"
              name={name}
              value={value}
              checked={tender.kind === value}
              onChange={() => tender.setKind(value as TenderKind)}
            />
            {label}
          </label>
        ))}
      </div>
      {errors.kind ? (
        <span className="rf-error" id={`${name}-error`}>
          {errors.kind}
        </span>
      ) : null}
    </fieldset>
  );
}

export function TenderFields({ tender, buttons = false }: { tender: Tender; buttons?: boolean }) {
  const { kind, facilities, errors } = tender;
  const number = kind ? NUMBER[kind] : null;
  return (
    <>
      {buttons ? <TenderKindButtons tender={tender} /> : null}
      <div className="rf-grid">
        {buttons ? null : (
          <SelectField
            label="Payment method"
            required
            value={kind}
            placeholder="Choose how it was paid"
            onChange={(v) => tender.setKind(v as TenderKind | '')}
            options={Object.entries(TENDER_KIND).map(([value, label]) => ({ value, label }))}
            error={errors.kind}
          />
        )}
        {facilities.length > 1 ? (
          <SelectField
            label="Facility"
            required
            value={tender.facilityId}
            placeholder="Choose a facility"
            onChange={tender.setFacilityId}
            options={facilities.map((f) => ({ value: f.id, label: f.name }))}
            error={errors.facility}
          />
        ) : facilities.length === 0 ? (
          <TextField
            label="Facility reference"
            required
            value={tender.facilityId}
            onChange={tender.setFacilityId}
            error={errors.facility}
          />
        ) : null}
        {number ? (
          <TextField
            label={number.label}
            required={number.missing !== null}
            hint={number.hint}
            value={tender.reference}
            onChange={tender.setReference}
            error={errors.reference}
          />
        ) : null}
      </div>
      {kind === 'external_terminal' ? (
        <p className="caption">
          Charge the card on the terminal first, then record it here. Never type a card number into
          this screen.
        </p>
      ) : null}
      {kind ? <TextArea label="Note" value={tender.notes} onChange={tender.setNotes} /> : null}
    </>
  );
}
