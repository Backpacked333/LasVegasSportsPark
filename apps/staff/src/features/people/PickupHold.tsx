/**
 * Holding a child's pickup while a dispute waits for a manager (SPK-IAM-005, SPK-ENTRY-007): the
 * desk names the adults who may not collect the child for now. The hold is recorded with
 * `POST /v1/access-reviews/{id}/pickup-hold`, ends by itself after 24 hours at the latest, and
 * touches nobody else: the other parent still collects. A review alone never stops anybody, and
 * the text says so. Shown only while staff check who collects a child and the viewer may hold.
 */
import type { Schema } from '@sportspark/api-client';
import { useState } from 'react';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError } from '../../ui/CommandFeedback';
import { CheckboxGroup, TextAreaField } from '../../ui/FormFields';
import { isUuid } from '../../ui/RecordRef';
import { formatDateTime } from '../../ui/time';
import { useSupervisedPickup } from '../operations/supervised-pickup';
import { personNameText, usePeopleNames } from './names';

export const HOLD_LABEL = 'Hold pickup for this adult until a manager decides';

export function useMayHoldPickup(): boolean {
  const pickup = useSupervisedPickup();
  return usePermissions().isPermitted('identity.place_pickup_hold') === true && pickup;
}

/** The adults who may collect this child now, as choices; nothing while there is none to hold. */
export function HeldAdults({
  subjectPersonId,
  value,
  onChange,
  error,
}: {
  subjectPersonId: string;
  value: readonly string[];
  onChange: (personIds: string[]) => void;
  error?: string | undefined;
}) {
  const allowed = useMayHoldPickup();
  const known = isUuid(subjectPersonId);
  const authority = useApiQuery({
    path: '/people/{id}/authority',
    request: { path: { id: subjectPersonId } },
    enabled: allowed && known,
  });
  const holding = (authority.data?.grants ?? []).filter(
    (g) =>
      g.subjectPersonId === subjectPersonId.trim().toLowerCase() &&
      g.permission === 'collect' &&
      g.status === 'effective',
  );
  const adults = [...new Map(holding.map((g) => [g.actorPersonId, g])).values()];
  const names = usePeopleNames(adults.map((g) => g.actorPersonId));
  if (!allowed || !known) return null;
  if (authority.error) {
    return (
      <p role="status">
        The list of adults who may collect this child could not be loaded. Keep the child at the
        desk and call a manager.{' '}
        <Button variant="secondary" onClick={() => void authority.refetch()}>
          Try again
        </Button>
      </p>
    );
  }
  if (!authority.data) return <p className="caption">Loading who may collect this child…</p>;
  if (adults.length === 0) {
    return <p className="caption">Nobody else can collect this child at the moment.</p>;
  }
  return (
    <CheckboxGroup
      legend={HOLD_LABEL}
      hint="The adult you choose cannot collect this child for up to 24 hours. Anyone you do not choose still can: opening the review alone stops nobody."
      options={adults.map((g) => ({
        value: g.actorPersonId,
        label: personNameText(names, g.actorPersonId) ?? g.actorDisplayName ?? 'Name not loaded',
      }))}
      value={value}
      onChange={onChange}
      error={error ?? null}
    />
  );
}

/** What the hold did, in the words the desk acts on. */
function HoldPlaced({ hold }: { hold: Schema<'PickupHold'> }) {
  return (
    <p role="status">
      Pickup is on hold until {formatDateTime(hold.heldUntil)}, or until a manager decides. Tell the
      manager on duty now.
    </p>
  );
}

/** The hold on a review that is already open (one a family opened, or one without a hold yet). */
export function PickupHoldPanel({ review }: { review: Schema<'AccessReview'> }) {
  const allowed = useMayHoldPickup();
  const { online } = useApp();
  const [adults, setAdults] = useState<string[]>([]);
  const [reason, setReason] = useState('');
  const [problems, setProblems] = useState<{ adults?: string; reason?: string }>({});
  const hold = useApiCommand('post', '/access-reviews/{id}/pickup-hold', {
    invalidate: [
      ['api', '/access-reviews/{id}'],
      ['api', '/people/{id}/authority'],
    ],
  });
  const live = review.status === 'open' || review.status === 'escalated';
  if (!allowed || !live) return null;
  const submit = () => {
    const next = {
      ...(adults.length === 0 ? { adults: 'Choose the adult who may not collect.' } : {}),
      ...(reason.trim() ? {} : { reason: 'Say why pickup is on hold.' }),
    };
    setProblems(next);
    if (Object.keys(next).length > 0) return;
    void hold
      .submit({
        path: { id: review.id },
        body: { personIds: adults, reason: reason.trim(), expectedRevision: review.revision },
      })
      .then(() => setAdults([]))
      .catch(() => undefined);
  };
  return (
    <section className="panel" aria-labelledby="pickup-hold-title">
      <h3 id="pickup-hold-title">Hold pickup</h3>
      {hold.data ? <HoldPlaced hold={hold.data} /> : null}
      <form
        noValidate
        className="form"
        aria-label="Hold pickup"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <HeldAdults
          subjectPersonId={review.subjectPersonId}
          value={adults}
          onChange={setAdults}
          error={problems.adults}
        />
        <TextAreaField
          label="Why pickup is on hold"
          required
          value={reason}
          onChange={setReason}
          maxLength={2000}
          error={problems.reason}
        />
        <Button type="submit" busy={hold.isProcessing} disabled={!online}>
          Hold pickup
        </Button>
      </form>
      <CommandError error={hold.error} onRetry={submit} />
    </section>
  );
}
