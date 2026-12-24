/**
 * SCR-S-25 Assisted registration (SPK-REG-009, SPK-IAM-002, SPK-PAY-012, SPK-REG-004,
 * SPK-PAY-002, SPK-REG-006, SPK-PAY-007): staff run the same commands the customer app uses, in
 * the same order: open a household basket (`POST /v1/baskets` naming the household adult), add
 * lines (each with its own participant, eligibility, price and policy), hold capacity
 * (server-owned expiry), price it (`POST /v1/registration-quotes`), then check out
 * (`POST /v1/registration-checkouts`). The API records the staff actor apart from the participant,
 * payer and form signer; nothing here signs a guardian acknowledgment.
 *
 * - Fulfillment is all-or-nothing: partial fulfillment needs the customer's own acceptance and its
 *   configuration is pending DEC-026, so it is not offered on the customer's behalf.
 * - Money is taken as cash, a check or a card on the complex's own terminal (`TenderFields`), each
 *   with the number it is found again by; staff never type card data, and a card through a payment
 *   provider (pending DEC-019) is not offered here. The API checks tender permissions. Installment
 *   plans are pending DEC-073.
 * - A basket the family reserved in the app (SPK-REG-006, "Waiting to pay") shows its code and
 *   deadline; a held basket can be reserved for a family that pays later (`DeskReservationPanel`).
 * - The payer's credits that may be used for a registration are applied unless staff untick them
 *   (SPK-PAY-009); when they cover everything, the registration completes without a payment.
 * - A checkout the family started with a card that did not go through is finished here with money
 *   taken at the desk (`FinishCheckoutAtDesk`), on the same held place and price.
 * - QUOTE_EXPIRED offers a new quote; PAYMENT_OUTCOME_UNKNOWN and `recovery_required` are recovery
 *   states that link to SCR-S-36 and never invite a second payment.
 * - Basket to checkout (FIN-04, ENR-06, SPK-UX-001): once checkout starts, the basket names its
 *   order (`orderRef`) and the checkout operation (`lastOperationId`). After a reload the screen
 *   follows that operation (`GET /v1/operations/{id}`) to its outcome, opens the checkout it
 *   names, and lists the order's payment attempts (`GET /v1/payments?orderId=`), so an unknown
 *   payment is never mistaken for a failure or a success and is never paid twice.
 * - People are found by name or contact (`GET /v1/people`, names only) or entered by reference.
 * - The intents offered for a line are the offering's (`GET /v1/offerings/{id}/registration-
 *   options`, ENR-05) with the participant's read-only eligibility before anything is added. An
 *   intent whose capability switch is off (CAPABILITIES-07, DEC-016) is never offered: the API
 *   lists it under `unavailableIntents` with its reason, shown as "turned off" with its decisions,
 *   and while the options are not read the permission view (`GET /v1/me/permissions`) keeps a
 *   switched-off intent out of the choices. The API still refuses the line (CAPABILITY_DISABLED).
 * - The API works out an open basket's eligibility each time it is read (SPK-REG-002), and for held
 *   places what is still to be signed, so the basket is read again when staff come back to the page
 *   and on "Check again": a waiver or form the parent signs in the app shows without a reload.
 * - Offline: commands are disabled and what was typed is kept.
 * - A quote line priced per session or with a member price evaluated (SPK-PAY-013, SPK-PAY-015;
 *   proposed amendments PA-02 and PA-04) shows the basis the quote stored: the per-class price,
 *   the count and the product, and which price applied and why. Nothing is worked out here.
 * - A line of an offering sold by tier or with add-ons (SPK-PAY-014, proposed amendment PA-03) or
 *   with a uniform (SPK-REG-012, proposed amendment PA-07) chooses its tier, days, add-ons and
 *   size from the offering's purchase options, which are empty while the capability is off. Each
 *   add-on and the uniform is its own quote line, shown with the basis the quote stored, and the
 *   basket line shows the estimate the API worked out, never the price of one session.
 */
import { ActorName } from '../../features/operations/ActorName';
import { familyFromState, type SavedFamily } from '../../features/people/FamilyForm';
import { usePeopleNames } from '../../features/people/names';
import { NewFamilyInline } from '../../features/people/NewFamilyInline';
import { displayName } from '../../features/people/people';
import {
  CAPABILITY_PRESENTATION,
  turnedOffLabel,
  type CapabilityId,
  type Schema,
} from '@sportspark/api-client';
import { useQueryClient } from '@tanstack/react-query';
import { Fragment, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { useApiCommand } from '../../api/useApiCommand';
import { useApiQuery } from '../../api/useApiQuery';
import { useOperation } from '../../api/useOperation';
import { CommandError, fieldErrorsOf } from '../../features/registration-finance/CommandError';
import { DeskReservationPanel } from '../../features/registration-finance/DeskReservation';
import { EligibilityView } from '../../features/registration-finance/Eligibility';
import {
  FinishCheckoutAtDesk,
  canFinishAtDesk,
  existingCheckoutOf,
} from '../../features/registration-finance/FinishCheckoutAtDesk';
import { useInstant } from '../../features/registration-finance/facilities';
import {
  Facts,
  SelectField,
  TextArea,
  TextField,
} from '../../features/registration-finance/fields';
import { formatMoney, humanize } from '../../features/registration-finance/format';
import {
  BASKET_STATUS,
  CHECKOUT_STATUS,
  HOLD_STATUS,
  LINE_OUTCOME,
  OPERATION_STATUS,
  PAYMENT_STATUS,
  QUOTE_STATUS,
  REGISTRATION_INTENT,
} from '../../features/registration-finance/labels';
import { OfferingName, PersonName } from '../../features/registration-finance/names';
import { OfferingPicker } from '../../features/registration-finance/OfferingPicker';
import { OfflineCaption, useOnline } from '../../features/registration-finance/offline';
import { PaymentAttemptList } from '../../features/registration-finance/PaymentAttempts';
import { PersonReferenceField } from '../../features/registration-finance/PersonSearch';
import {
  basketLinePrice,
  lineKindLabel,
  quoteLineBasisLines,
} from '../../features/registration-finance/price-basis';
import {
  EMPTY_SELECTION,
  PurchaseChoices,
  purchaseLineFields,
  purchaseSelectionErrors,
  usePurchaseOptions,
  type PurchaseSelection,
} from '../../features/registration-finance/PurchaseChoices';
import {
  UseCreditField,
  useRegistrationCredits,
} from '../../features/registration-finance/registration-credits';
import { REGISTRATION_LINKS, SectionNav } from '../../features/registration-finance/SectionNav';
import { TenderFields, useTender } from '../../features/registration-finance/TenderFields';
import { useNow } from '../../providers/AppProviders';
import { outcomePending, useSameRequest } from '../../features/registration-finance/sameRequest';
import { Button } from '../../ui/Button';
import { CommandButton } from '../../ui/CommandButton';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import '../../features/grow/grow.css';

type Basket = Schema<'Basket'>;
type Quote = Schema<'Quote'>;
type Checkout = Schema<'Checkout'>;
type Intent = Schema<'RegistrationIntent'>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The capability switch behind each Package G intent (DEC-016; the API's INTENT_CAPABILITIES). */
const INTENT_CAPABILITY: Partial<Record<Intent, CapabilityId>> = {
  membership: 'memberships',
  package_purchase: 'session_packages',
  rental_request: 'rentals',
  party_request: 'parties',
  pickup: 'pickup_sessions',
};

/** "Membership (when applicable): Memberships turned off". */
function turnedOffIntent(intent: Intent, capability: CapabilityId): string {
  const presentation = CAPABILITY_PRESENTATION[capability];
  return `${REGISTRATION_INTENT[intent]}: ${turnedOffLabel(presentation.label)}`;
}

/**
 * Whose terms paying in parts follows (SPK-PAY-002, SPK-PAY-006). `defaults` names each term the
 * approved version leaves open ("installment.maxInstallments: …"), written for the record with its
 * codes: never shown.
 */
function installmentTerms(policies: Quote['policies']): string {
  if (!policies.installmentPolicyVersionId) return 'standard terms';
  return policies.defaults.some((entry) => entry.startsWith('installment'))
    ? 'the approved terms, and standard terms for what they leave open'
    : 'the approved terms';
}

const BASKET_KEY = ['api', '/baskets/{id}'] as const;
/** Basket states in which pricing, payment or its outcome is shown. */
const PRICED_STATUSES: readonly Basket['status'][] = [
  'held',
  'checking_out',
  'fulfilled',
  'partially_fulfilled',
];

/** Reload the basket after a stale or invalid answer; the form keeps what was typed. */
function useBasketReload(reset: () => void) {
  const queryClient = useQueryClient();
  return () => {
    reset();
    void queryClient.invalidateQueries({ queryKey: BASKET_KEY });
  };
}

function StartBasket() {
  const navigate = useNavigate();
  const online = useOnline();
  // A family saved on "New person or family" is chosen already.
  const handedOver = familyFromState(useLocation().state);
  const [owner, setOwner] = useState(handedOver?.adult.id ?? '');
  const [payer, setPayer] = useState('');
  const [added, setAdded] = useState<SavedFamily | null>(handedOver);
  const [local, setLocal] = useState<Record<string, string>>({});
  const create = useApiCommand('post', '/baskets');
  const server = fieldErrorsOf(create.error);
  return (
    <section className="rf-panel" aria-labelledby="start-basket-title">
      <h3 id="start-basket-title">Start a household basket</h3>
      <p className="caption">
        Name the household adult the registration belongs to. The participant, payer and any form
        signer stay distinct from you, the staff actor, who is recorded separately. Search by name
        or contact, or find people in <Link to="/people">People and families</Link>.
      </p>
      <NewFamilyInline
        label="New customer or family"
        title="New customer or family"
        onSaved={(family) => {
          setOwner(family.adult.id);
          setPayer('');
          setLocal({});
          setAdded(family);
        }}
      />
      {added ? (
        <p role="status">
          {added.adult.name} has a record and is chosen as the household adult.
          {added.children.length > 0
            ? ` ${added.children.map((c) => c.name).join(' and ')} can be registered next.`
            : ''}
        </p>
      ) : null}
      <form
        noValidate
        aria-label="Start a household basket"
        onSubmit={(event) => {
          event.preventDefault();
          const errors: Record<string, string> = {};
          if (!UUID.test(owner.trim()))
            errors.ownerPersonId = 'Enter the household adult’s person reference.';
          if (payer.trim() && !UUID.test(payer.trim()))
            errors.payerPersonId = 'Enter a person reference or leave empty.';
          setLocal(errors);
          if (Object.keys(errors).length > 0) return;
          create
            .submit({
              body: {
                ownerPersonId: owner.trim(),
                ...(payer.trim() ? { payerPersonId: payer.trim() } : {}),
                fulfillmentMode: 'all_or_nothing',
                acceptPartialFulfillment: false,
              },
            })
            .then((basket) => {
              // A child added a moment ago is the likely participant (kept in memory, not in the
              // address); an adult who came alone registers themselves.
              const participant =
                added?.adult.id === owner.trim()
                  ? (added.children[0]?.id ?? added.adult.id)
                  : undefined;
              return navigate(`/registrations/assisted/${basket.id}`, {
                state: participant ? { participantPersonId: participant } : undefined,
              });
            })
            .catch(() => undefined);
        }}
      >
        <div className="rf-grid">
          <PersonReferenceField
            label="Household adult"
            required
            value={owner}
            onChange={setOwner}
            error={local.ownerPersonId ?? server.ownerPersonId}
          />
          <PersonReferenceField
            label="Payer"
            hint="Leave empty when the household adult pays."
            value={payer}
            onChange={setPayer}
            error={local.payerPersonId ?? server.payerPersonId}
          />
        </div>
        <p className="caption">
          Everything in the basket is registered together. If one place cannot be had, none is taken
          and nothing is charged.
        </p>
        <div className="rf-actions">
          <Button type="submit" busy={create.isProcessing} disabled={!online}>
            Start basket
          </Button>
        </div>
        <OfflineCaption action="starting a basket" />
        <CommandError error={create.error} />
      </form>
    </section>
  );
}

function LineItem({ basket, line }: { basket: Basket; line: Basket['lines'][number] }) {
  const online = useOnline();
  const remove = useApiCommand('post', '/baskets/{id}/lines/{lineId}/remove', {
    invalidate: [BASKET_KEY],
  });
  const reloadAfterRemove = useBasketReload(remove.reset);
  const forms = line.policies.requiredFormPolicyVersionIds.length;
  // SPK-PAY-013, SPK-PAY-014, SPK-PAY-015: the API's estimate where the line has one.
  const price = basketLinePrice(line.price);
  return (
    <li aria-labelledby={`line-${line.id}`}>
      <div className="row-text">
        <span className="row-title" id={`line-${line.id}`}>
          <PersonName id={line.participantPersonId} fallback="Participant" />:{' '}
          <OfferingName id={line.offeringId} />
        </span>
        <span className="caption">
          {REGISTRATION_INTENT[line.intent]} · quantity {line.quantity} · price {price.amount}
          {line.requiresApproval ? ' · needs approval before payment' : ''}
        </span>
        {price.notes.length > 0 ? <span className="caption">{price.notes.join(' · ')}</span> : null}
        {line.selectedSessionIds ? (
          <span className="caption">
            {line.selectedSessionIds.length === 1
              ? '1 day chosen'
              : `${line.selectedSessionIds.length} days chosen`}
          </span>
        ) : null}
        {line.addons.map((addon) => (
          <span className="caption" key={addon.addonId}>
            Add-on {addon.name}: {formatMoney(addon.priceMinor, addon.currency)}
            {addon.selection === 'per_session'
              ? ` each × ${addon.quantity === 1 ? '1 day' : `${addon.quantity} days`}`
              : ''}
          </span>
        ))}
        {line.uniform ? (
          <span className="caption">
            Uniform {line.uniform.name}, size {line.uniform.size}
            {line.uniform.priceMinor !== null && line.uniform.currency
              ? `: ${formatMoney(line.uniform.priceMinor, line.uniform.currency)}`
              : ': not charged'}
            {line.uniform.returningHolderFree && line.uniform.heldUniformOrderId
              ? ' (already held: the quote will not charge it again)'
              : ''}
          </span>
        ) : null}
        <StatusBadge {...LINE_OUTCOME[line.outcome]} />
        {line.outcomeReason ? <span className="caption">{line.outcomeReason}</span> : null}
        <EligibilityView result={line.eligibility} label="Line eligibility" />
        {forms > 0 ? (
          <span className="caption">
            {forms} required form(s): signed by the participant or a guardian in the customer app.
            Staff never sign a guardian acknowledgment.
          </span>
        ) : null}
        {line.enrollmentId ? (
          <Link to={`/registrations/enrollments/${line.enrollmentId}`}>Open the enrollment</Link>
        ) : null}
      </div>
      {basket.status === 'open' ? (
        <Button
          variant="secondary"
          busy={remove.isProcessing}
          disabled={!online}
          aria-label={`Remove line ${line.sequence}`}
          onClick={() => {
            remove
              .submit({
                path: { id: basket.id, lineId: line.id },
                body: { expectedRevision: basket.revision },
              })
              .catch(() => undefined);
          }}
        >
          Remove
        </Button>
      ) : null}
      <CommandError error={remove.error} onReload={reloadAfterRemove} />
    </li>
  );
}

function AddLine({ basket }: { basket: Basket }) {
  const online = useOnline();
  const suggested = (useLocation().state as { participantPersonId?: unknown } | null)
    ?.participantPersonId;
  const [participant, setParticipant] = useState(typeof suggested === 'string' ? suggested : '');
  const ownerName = usePeopleNames([basket.ownerPersonId]).get(basket.ownerPersonId);
  const [offeringId, setOfferingId] = useState('');
  const [intent, setIntent] = useState<Intent | ''>('');
  const [local, setLocal] = useState<Record<string, string>>({});
  // SPK-PAY-014, SPK-REG-012: the tier, days, add-ons and uniform size, when the offering has any.
  const [choices, setChoices] = useState<PurchaseSelection>(EMPTY_SELECTION);
  const purchase = usePurchaseOptions(offeringId);
  const add = useApiCommand('post', '/baskets/{id}/lines', { invalidate: [BASKET_KEY] });
  const reloadAfterAdd = useBasketReload(add.reset);
  const server = fieldErrorsOf(add.error);
  const participantId = UUID.test(participant.trim()) ? participant.trim() : '';
  // ENR-05: what the offering accepts and the participant's read-only eligibility per intent.
  const options = useApiQuery({
    path: '/offerings/{id}/registration-options',
    request: {
      path: { id: offeringId },
      query: participantId ? { participantPersonIds: participantId } : {},
    },
    enabled: offeringId !== '',
    refetchOnWindowFocus: 'always',
  });
  const permissions = usePermissions();
  const available = options.data?.availableIntents;
  // CAPABILITIES-07: the API's reason for each intent it takes but cannot use now; while the
  // options are not read, the permission view keeps a switched-off intent out of the choices.
  const switchedOff = new Map<Intent, CapabilityId>(
    (options.data?.unavailableIntents ?? []).map((u) => [u.intent, u.capability]),
  );
  for (const value of Object.keys(REGISTRATION_INTENT) as Intent[]) {
    const capability = INTENT_CAPABILITY[value];
    if (capability && permissions.isCapabilityEnabled(capability) === false) {
      switchedOff.set(value, capability);
    }
  }
  // A new team is entered in its season ("Add a team"): a line would take money for a team that
  // is never created (SPK-COMP-001), so it is never offered here.
  const takesTeams = available?.includes('create_team_entry') === true;
  const addable = available?.filter((value) => value !== 'create_team_entry');
  const intentChoices = (
    addable ??
    (Object.keys(REGISTRATION_INTENT) as Intent[]).filter((value) => value !== 'create_team_entry')
  )
    .filter((value) => !switchedOff.has(value))
    .map((value) => ({ value, label: REGISTRATION_INTENT[value] }));
  // What this offering takes but cannot be added now: the API's list, and any intent it still
  // listed as available whose switch the permission view reports off since.
  const offeredOff: Array<[Intent, CapabilityId]> = options.data
    ? [
        // An API build from before CAPABILITIES-07 sends no list.
        ...(options.data.unavailableIntents ?? []).map((u): [Intent, CapabilityId] => [
          u.intent,
          u.capability,
        ]),
        ...(available ?? []).flatMap((value): Array<[Intent, CapabilityId]> => {
          const capability = switchedOff.get(value);
          return capability ? [[value, capability]] : [];
        }),
      ]
    : [];
  const chosenOff = intent !== '' ? switchedOff.get(intent) : undefined;
  const notAccepted =
    intent !== '' &&
    chosenOff === undefined &&
    available !== undefined &&
    !available.includes(intent);
  const intentError = chosenOff
    ? `${turnedOffIntent(intent as Intent, chosenOff)}: it cannot be added now.`
    : notAccepted
      ? 'This offering does not accept this intent.'
      : null;
  const preview =
    intent && participantId
      ? options.data?.participants
          .find((p) => p.personId === participantId)
          ?.intents.find((i) => i.intent === intent)?.eligibility
      : undefined;
  return (
    <>
      {ownerName ? (
        <NewFamilyInline
          label="New child in this household"
          title="New child"
          existingAdult={{ id: basket.ownerPersonId, name: displayName(ownerName) }}
          onSaved={(family) => {
            const child = family.children[0];
            if (child) setParticipant(child.id);
          }}
        />
      ) : null}
      <form
        noValidate
        aria-label="Add a participant and offering"
        onSubmit={(event) => {
          event.preventDefault();
          const errors: Record<string, string> = {};
          if (!UUID.test(participant.trim()))
            errors.participantPersonId = 'Enter the participant’s person reference.';
          if (!offeringId) errors.offeringId = 'Choose an offering.';
          if (!intent) errors.intent = 'Choose the registration intent.';
          else if (intentError) errors.intent = intentError;
          Object.assign(errors, purchaseSelectionErrors(choices, purchase.data));
          setLocal(errors);
          if (Object.keys(errors).length > 0 || !intent) return;
          add
            .submit({
              path: { id: basket.id },
              body: {
                participantPersonId: participant.trim(),
                offeringId,
                intent,
                quantity: 1,
                expectedRevision: basket.revision,
                ...purchaseLineFields(choices, purchase.data),
              },
            })
            .then(() => {
              setParticipant('');
              setOfferingId('');
              setChoices(EMPTY_SELECTION);
            })
            .catch(() => undefined);
        }}
      >
        <h4>Add a participant and offering</h4>
        <div className="rf-grid">
          <PersonReferenceField
            label="Participant"
            required
            value={participant}
            onChange={setParticipant}
            error={local.participantPersonId ?? server.participantPersonId}
          />
          <SelectField
            label="Registration intent"
            required
            value={intent}
            placeholder="Choose an intent"
            onChange={(v) => setIntent(v as Intent | '')}
            options={intentChoices}
            error={local.intent ?? server.intent ?? intentError}
          />
        </div>
        <OfferingPicker
          label="Offering"
          value={offeringId}
          onChange={(id) => {
            setOfferingId(id);
            setChoices(EMPTY_SELECTION);
          }}
        />
        {local.offeringId ? <p className="rf-error">{local.offeringId}</p> : null}
        <PurchaseChoices
          offeringId={offeringId}
          options={purchase.data}
          value={choices}
          onChange={setChoices}
          errors={{
            priceTierId: local.priceTierId ?? server.priceTierId,
            selectedSessionIds: local.selectedSessionIds ?? server.selectedSessionIds,
            addons: server.addons,
            uniform: local.uniform ?? server.uniform,
          }}
        />
        {offeringId && options.error ? (
          <p className="caption">
            The intents this offering accepts could not be read ({options.error.code}); the system
            checks the intent when the line is added.
          </p>
        ) : null}
        {addable ? (
          <p className="caption">
            {addable.length > 0
              ? `This offering accepts: ${addable.map((i) => REGISTRATION_INTENT[i]).join(', ')}.`
              : 'This offering takes no intent that can be added now.'}
          </p>
        ) : null}
        {takesTeams ? (
          <p className="caption">
            A new team is not added here. Open Leagues, the season, then &ldquo;Add a team&rdquo;.
          </p>
        ) : null}
        {offeredOff.length > 0 ? (
          <p
            className="caption"
            data-testid="intents-turned-off"
            data-decisions={offeredOff
              .flatMap(([, capability]) => CAPABILITY_PRESENTATION[capability].decisions)
              .join(' ')}
          >
            Turned off, not offered:{' '}
            {offeredOff.map(([value, capability]) => turnedOffIntent(value, capability)).join('; ')}
            .
          </p>
        ) : null}
        {preview ? (
          <EligibilityView result={preview} label="Eligibility before adding (read only)" />
        ) : null}
        <div className="rf-actions">
          <Button type="submit" busy={add.isProcessing} disabled={!online}>
            Add to basket
          </Button>
        </div>
        <OfflineCaption action="adding a line" />
        <CommandError error={add.error} onReload={reloadAfterAdd} />
      </form>
    </>
  );
}

function QuoteView({ quote }: { quote: Quote }) {
  const instant = useInstant();
  const now = useNow();
  const expired = quote.status === 'expired' || new Date(quote.expiresAt) <= now;
  return (
    <div role="group" aria-label="Quote">
      <p>
        <StatusBadge {...QUOTE_STATUS[expired ? 'expired' : quote.status]} />{' '}
        <span className="caption" data-quote-id={quote.id}>
          Prices held until {instant(quote.expiresAt)}
        </span>
      </p>
      <div className="rf-table-wrap">
        <table className="rf-table" aria-label="Quote lines">
          <thead>
            <tr>
              <th scope="col">Participant and item</th>
              <th scope="col">Base price</th>
              <th scope="col">Discounts</th>
              <th scope="col">Taxes and fees</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {quote.lines.map((line) => (
              <tr key={line.id}>
                <td>
                  <PersonName id={line.participantPersonId} fallback="Participant" />:{' '}
                  {/* SPK-PAY-014, SPK-REG-012: an add-on or uniform is its own line. */}
                  {lineKindLabel(line) ? `${lineKindLabel(line)}: ` : ''}
                  {line.description}
                </td>
                <td>
                  {formatMoney(line.baseAmountMinor, line.currency)}
                  {/* SPK-PAY-013 to SPK-PAY-015, SPK-REG-012: the stored basis of the line. */}
                  {quoteLineBasisLines(line).map((text) => (
                    <div className="caption" key={text}>
                      {text}
                    </div>
                  ))}
                </td>
                <td>
                  {formatMoney(line.discountMinor, line.currency)}
                  {line.discounts.map((d) => (
                    <div className="caption" key={d.discountDefinitionId}>
                      {d.name}: {d.explanation.join(' ')}
                    </div>
                  ))}
                </td>
                <td>
                  {formatMoney(line.taxMinor + line.feeMinor, line.currency)}
                  {line.charges.map((c) => (
                    <div className="caption" key={c.code}>
                      {c.label}: {formatMoney(c.amountMinor, line.currency)}
                      {c.inclusive ? ' (included)' : ''}
                    </div>
                  ))}
                </td>
                <td>{formatMoney(line.totalMinor, line.currency)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Facts
        label="Quote totals"
        items={[
          ['Subtotal', formatMoney(quote.subtotalMinor, quote.currency)],
          ['Discounts', formatMoney(quote.discountMinor, quote.currency)],
          ['Taxes', formatMoney(quote.taxMinor, quote.currency)],
          ['Fees', formatMoney(quote.feeMinor, quote.currency)],
          ['Total', formatMoney(quote.totalMinor, quote.currency)],
          ['Credits applied', formatMoney(quote.creditsAppliedMinor, quote.currency)],
          ['Due now', formatMoney(quote.dueNowMinor, quote.currency)],
          [
            'Future obligations',
            quote.futureObligations.length === 0
              ? 'None'
              : quote.futureObligations
                  .map(
                    (o) => `${formatMoney(o.amountMinor, quote.currency)} due ${instant(o.dueAt)}`,
                  )
                  .join('; '),
          ],
        ]}
      />
      <p
        className="caption"
        data-refund-policy-version-id={quote.policies.refundPolicyVersionId ?? undefined}
        data-overpayment-policy-version-id={quote.policies.overpaymentPolicyVersionId ?? undefined}
      >
        Refunds: {quote.policies.refundPolicyVersionId ? 'the approved terms' : 'standard terms'}.
        Overpayments:{' '}
        {quote.policies.overpaymentPolicyVersionId ? 'the approved terms' : 'standard terms'}.
        Paying in parts: {installmentTerms(quote.policies)}.
      </p>
    </div>
  );
}

function CheckoutResult({
  checkout,
  ownerPersonId,
}: {
  checkout: Checkout;
  ownerPersonId: string;
}) {
  return (
    <section className="rf-panel" aria-labelledby="checkout-result-title" aria-live="polite">
      <h4 id="checkout-result-title">Checkout</h4>
      <p>
        <StatusBadge {...CHECKOUT_STATUS[checkout.status]} />
        {checkout.payment ? (
          <>
            {' '}
            <StatusBadge {...PAYMENT_STATUS[checkout.payment.status]} />
          </>
        ) : null}
      </p>
      {checkout.status === 'completed' ? (
        <>
          <p>
            Registered. The enrollments are linked to the household. A customer who has no account
            yet sees them in the app with a claim code:{' '}
            <Link to={`/people/${ownerPersonId}`}>open their record</Link> and choose “Give a claim
            code”.
          </p>
          <ul aria-label="Enrollments created">
            {checkout.enrollmentIds.map((id) => (
              <li key={id}>
                <Link to={`/registrations/enrollments/${id}`} data-enrollment-id={id}>
                  {checkout.enrollmentIds.length === 1
                    ? 'Open the enrollment'
                    : `Open enrollment ${checkout.enrollmentIds.indexOf(id) + 1}`}
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {checkout.payment && checkout.payment.status === 'unknown' ? (
        <div data-testid="state-recovery">
          <StatusBadge tone="warning" label="Recovery required: payment outcome unknown" />
          <p>
            Do not take payment again. The attempt must be reconciled from provider evidence first.
          </p>
          <Link to={`/finance/payments/${checkout.payment.id}`}>Reconcile the payment attempt</Link>
        </div>
      ) : null}
      {checkout.status === 'recovery_required' ? (
        <p>
          Money was received but the registration could not be completed. The finance operator queue
          owns it: <Link to={`/finance/checkouts/${checkout.id}`}>open the checkout recovery</Link>.
        </p>
      ) : null}
      {checkout.receipt ? (
        <p className="caption">
          Receipt {formatMoney(checkout.receipt.amountMinor, checkout.receipt.currency)}; allocated{' '}
          {formatMoney(checkout.receipt.allocatedMinor, checkout.receipt.currency)}; excess{' '}
          {formatMoney(checkout.receipt.excessMinor, checkout.receipt.currency)}.
        </p>
      ) : null}
      {checkout.nextAction ? (
        <p className="caption">Next action: {humanize(checkout.nextAction)}</p>
      ) : null}
    </section>
  );
}

function CheckoutById({
  checkoutId,
  ownerPersonId,
}: {
  checkoutId: string;
  ownerPersonId: string;
}) {
  const checkout = useApiQuery({
    path: '/registration-checkouts/{id}',
    request: { path: { id: checkoutId } },
  });
  return (
    <QueryBoundary query={checkout} label="the checkout" empty={{ title: '', description: '' }}>
      {(data) => <CheckoutResult checkout={data} ownerPersonId={ownerPersonId} />}
    </QueryBoundary>
  );
}

/**
 * FIN-04, ENR-06 (SPK-UX-001): the checkout a basket started, from the basket's own references:
 * the checkout operation's state and outcome, the checkout it names once known, and the order's
 * payment attempts. Nothing here retries a payment. A checkout whose card did not go through keeps
 * its operation running while it waits for money, so nothing here warns against taking it.
 */
function CheckoutTrace({ basket, waitsForMoney }: { basket: Basket; waitsForMoney: boolean }) {
  const orderId = basket.orderRef && UUID.test(basket.orderRef) ? basket.orderRef : null;
  const operation = useOperation(basket.lastOperationId);
  const op = operation.data;
  const result =
    op?.result && typeof op.result === 'object' ? (op.result as Record<string, unknown>) : null;
  const checkoutId = typeof result?.['checkoutId'] === 'string' ? result['checkoutId'] : null;
  return (
    <section className="rf-panel" aria-labelledby="checkout-trace-title">
      <h4 id="checkout-trace-title">Checkout of this basket</h4>
      <Facts
        label="Checkout references"
        items={[
          [
            'Order',
            orderId ? (
              <Link key="order" to={`/finance/orders/${orderId}`} data-order-id={orderId}>
                Open the order
              </Link>
            ) : (
              'No order yet'
            ),
          ],
          [
            'Checkout operation',
            basket.lastOperationId ? (
              op ? (
                <StatusBadge key="op" {...OPERATION_STATUS[op.status]} />
              ) : operation.error ? (
                `Not available (${operation.error.code})`
              ) : (
                'Loading…'
              )
            ) : (
              'Not recorded'
            ),
          ],
        ]}
      />
      {op && (op.status === 'pending' || op.status === 'running') && !waitsForMoney ? (
        <p role="status">
          The checkout is still running; this updates when it finishes. Do not take payment again.
        </p>
      ) : null}
      {op?.error ? (
        <p>
          {op.status === 'recovery_required'
            ? 'Recovery required: money was received but the registration could not be completed. The finance operator queue owns it.'
            : 'The checkout did not complete.'}{' '}
          <span className="caption">
            {op.error.code}: {op.error.message}
          </span>
        </p>
      ) : null}
      {checkoutId ? (
        <CheckoutById checkoutId={checkoutId} ownerPersonId={basket.ownerPersonId} />
      ) : null}
      {orderId ? (
        <PaymentAttemptList
          filter={{ orderId }}
          label="Payment attempts of the order"
          showPayer={false}
        />
      ) : null}
    </section>
  );
}

/**
 * SPK-PAY-012: the checkout of a basket that is checking out, found through its payment attempts
 * (its operation names it only once it ended), so a failed card can be finished at the desk.
 */
function useStartedCheckout(basket: Basket, refusedFor: string | null) {
  const orderId = basket.orderRef && UUID.test(basket.orderRef) ? basket.orderRef : null;
  const attempts = useApiQuery({
    path: '/payments',
    request: { query: { limit: 50, orderId: orderId ?? '' } },
    enabled: refusedFor === null && orderId !== null && basket.status === 'checking_out',
  });
  const checkoutId =
    refusedFor ?? attempts.data?.items.find((a) => a.checkoutId !== null)?.checkoutId ?? null;
  const checkout = useApiQuery({
    path: '/registration-checkouts/{id}',
    request: { path: { id: checkoutId ?? '' } },
    enabled: checkoutId !== null,
  });
  return checkout.data ?? null;
}

function PriceAndPay({ basket }: { basket: Basket }) {
  const online = useOnline();
  const [codes, setCodes] = useState('');
  // SPK-PAY-009: the family's credit is used unless staff say otherwise.
  const [useCredit, setUseCredit] = useState(true);
  const { credits, ready: creditsReady } = useRegistrationCredits(
    basket.payerPersonId ?? basket.ownerPersonId,
    basket.currency,
    basket.status === 'held',
  );
  // A reserved place is paid where the family was told to come.
  const tender = useTender(basket.deskReservation?.facility.id);
  const quote = useApiCommand('post', '/registration-quotes');
  const checkout = useApiCommand('post', '/registration-checkouts', { invalidate: [BASKET_KEY] });
  const current = quote.data ?? null;
  const same = useSameRequest(checkout.submit);
  // SPK-PAY-007: after no answer or PAYMENT_OUTCOME_UNKNOWN the payment may have been taken. No
  // new price or payment is offered until the attempt is reconciled; only the same request may be
  // retried, and the intent is never reset from here.
  const unresolved = outcomePending(checkout.error);
  // SPK-PAY-012: the family started paying by card; what was handed over was not recorded.
  const refusedFor = existingCheckoutOf(checkout.error);
  const started = useStartedCheckout(basket, refusedFor);
  const finishAtDesk = started !== null && canFinishAtDesk(started);

  const requestQuote = (withCredit = useCredit) => {
    if (unresolved) return;
    checkout.reset();
    same.forget();
    const discountCodes = codes
      .split(',')
      .map((c) => c.trim())
      .filter(Boolean);
    quote
      .submit({
        body: {
          basketId: basket.id,
          discountCodes,
          creditIds: withCredit ? credits.map((c) => c.id) : [],
          paymentPlan: { kind: 'full' },
        },
      })
      .catch(() => undefined);
  };
  const requote = () => {
    if (unresolved) return;
    quote.reset();
    checkout.reset();
    same.forget();
    requestQuote();
  };
  const pay = () => {
    if (!current) return;
    const taken = current.dueNowMinor > 0 ? tender.check() : null;
    if (current.dueNowMinor > 0 && !taken) return;
    same
      .send({
        body: {
          quoteId: current.id,
          authorizeFutureInstallments: false,
          ...(taken ? { payment: { method: 'cash' as const, ...taken } } : {}),
        },
      })
      .catch(() => undefined);
  };

  return (
    <section className="rf-panel" aria-labelledby="price-pay-title">
      <h3 id="price-pay-title">Price and payment</h3>
      {basket.approvalPending ? (
        <p>
          A line needs approval before payment is captured. It is in the{' '}
          <Link to="/registrations/queue">approval queue</Link>.
        </p>
      ) : null}
      {basket.status === 'held' && !checkout.data && !unresolved && !refusedFor ? (
        <>
          <TextField label="Discount codes (comma separated)" value={codes} onChange={setCodes} />
          <UseCreditField
            credits={credits}
            checked={useCredit}
            onChange={(use) => {
              setUseCredit(use);
              // A price already shown is worked out again, so what is due is never the old amount.
              if (current) requestQuote(use);
            }}
          />
          <div className="rf-actions">
            <Button
              busy={quote.isProcessing}
              disabled={!online || !creditsReady}
              onClick={() => requestQuote()}
            >
              {current ? 'Price again' : 'Price the basket'}
            </Button>
          </div>
          <p className="caption">
            Prices come from the price rules of each offering, never from this screen.
          </p>
        </>
      ) : null}
      {finishAtDesk && !checkout.data ? (
        <FinishCheckoutAtDesk
          checkout={started}
          facilityId={basket.deskReservation?.facility.id}
          heldUntil={basket.holdExpiresAt}
        />
      ) : basket.status === 'checking_out' && !checkout.data && !checkout.error ? (
        // SPK-PAY-007 recovery: a checkout in flight (for example after a reload) is never a
        // reason to take payment again.
        <section className="state" data-testid="checkout-in-progress" aria-live="polite">
          <StatusBadge tone="warning" label="Checkout in progress: do not take payment again" />
          <p>
            A checkout for this basket is in progress or its payment outcome is being confirmed.
            Check the payment before doing anything else.
          </p>
          <Link to="/finance/payments">Open unknown payment outcomes</Link>
        </section>
      ) : basket.status !== 'held' && !checkout.data ? (
        <p>
          This basket is {BASKET_STATUS[basket.status].label}. Each line links to its enrollment
          once one exists.
        </p>
      ) : null}
      {basket.status !== 'held' && !checkout.data && basket.orderRef ? (
        // The checkout sets the order reference and its operation together (FIN-04).
        <CheckoutTrace basket={basket} waitsForMoney={finishAtDesk} />
      ) : null}
      <CommandError error={quote.error} onRequote={requote} />
      {current && !unresolved ? <QuoteView quote={current} /> : null}
      {current && !checkout.data && basket.status === 'held' && !unresolved && !refusedFor ? (
        <form
          noValidate
          aria-label="Take payment"
          onSubmit={(event) => {
            event.preventDefault();
            pay();
          }}
        >
          {current.dueNowMinor > 0 ? (
            <>
              <TenderFields tender={tender} />
              <p className="caption">
                Recording the payment confirms the registration; eligibility, approval and places
                are still checked.
              </p>
            </>
          ) : (
            <p>
              {current.creditsAppliedMinor > 0
                ? 'The credit covers it: nothing is left to pay.'
                : 'Nothing is due now.'}{' '}
              Completing the checkout confirms the registration.
            </p>
          )}
          <div className="rf-actions">
            <Button type="submit" busy={checkout.isProcessing} disabled={!online}>
              {current.dueNowMinor > 0 ? 'Record payment and check out' : 'Complete registration'}
            </Button>
          </div>
          <OfflineCaption action="checking out" />
          {checkout.isProcessing ? <p role="status">Processing the checkout…</p> : null}
        </form>
      ) : null}
      {refusedFor ? (
        <>
          <p role="alert">
            This payment was not recorded: the family had already started to pay by card.
          </p>
          {started && !finishAtDesk ? (
            <CheckoutResult checkout={started} ownerPersonId={basket.ownerPersonId} />
          ) : null}
        </>
      ) : (
        <CommandError
          error={checkout.error}
          onRequote={unresolved ? undefined : requote}
          currency={current?.currency}
          onRetry={same.retry}
        />
      )}
      {checkout.data ? (
        <CheckoutResult checkout={checkout.data} ownerPersonId={basket.ownerPersonId} />
      ) : null}
    </section>
  );
}

/**
 * SPK-REG-009: a line that still lacks something may be settled on the parent's own phone while
 * staff wait. The page reads the basket again when it is opened again; this does it on request.
 */
function CheckAgain({
  waivers,
  checking,
  onCheck,
}: {
  /** The participants whose waiver is missing: the desk can take it on their record. */
  waivers: readonly string[];
  checking: boolean;
  onCheck: () => void;
}) {
  return (
    <div className="rf-actions">
      <CommandButton variant="secondary" busy={checking} onClick={onCheck}>
        Check again
      </CommandButton>
      <span className="caption">
        When the parent signs a form or accepts a waiver in the app, it shows here when you come
        back to this page or check again.
        {waivers.length > 0 ? (
          <>
            {' '}
            No app? Let them accept the waiver on your screen, or record the signed paper, on the
            record of{' '}
            {waivers.map((id, index) => (
              <Fragment key={id}>
                {index > 0 ? ', ' : null}
                <Link to={`/people/${id}`}>
                  <PersonName id={id} fallback="the participant" />
                </Link>
              </Fragment>
            ))}
            .
          </>
        ) : null}
      </span>
    </div>
  );
}

/** What the family settles in the app while staff have the basket: a form or a waiver to sign. */
const SIGNED_IN_THE_APP: readonly string[] = ['complete_acknowledgment', 'accept_waiver'];

/** The participants one of these is still to be done for, while the basket is being worked on. */
function waitingOn(basket: Basket, actions: readonly string[]): string[] {
  if (!['open', 'held', 'checking_out'].includes(basket.status)) return [];
  const lines = basket.lines.filter((line) =>
    line.eligibility?.reasons.some((r) => actions.includes(r.requiredAction)),
  );
  return [...new Set(lines.map((line) => line.participantPersonId))];
}

function BasketView({
  basket,
  checking,
  onCheck,
}: {
  basket: Basket;
  checking: boolean;
  onCheck: () => void;
}) {
  const instant = useInstant();
  const online = useOnline();
  const now = useNow();
  const queryClient = useQueryClient();
  const [releaseReason, setReleaseReason] = useState('');
  const hold = useApiCommand('post', '/baskets/{id}/hold', { invalidate: [BASKET_KEY] });
  const release = useApiCommand('post', '/baskets/{id}/release', { invalidate: [BASKET_KEY] });
  const reloadAfterRelease = useBasketReload(release.reset);
  const reload = () => {
    hold.reset();
    void queryClient.invalidateQueries({ queryKey: BASKET_KEY });
  };
  const live = basket.status === 'open' || basket.status === 'held';
  return (
    <>
      <p>
        <StatusBadge {...BASKET_STATUS[basket.status]} />
      </p>
      <Facts
        label="Basket"
        items={[
          ['Household adult', <PersonName key="owner" id={basket.ownerPersonId} />],
          ['Payer', <PersonName key="payer" id={basket.payerPersonId ?? basket.ownerPersonId} />],
          ['Recorded by', <ActorName key="by" actor={basket.createdBy} />],
          [
            'Fulfillment',
            basket.fulfillmentMode === 'all_or_nothing'
              ? 'All or nothing'
              : 'Partial (customer accepted)',
          ],
          ['Subtotal of base prices', formatMoney(basket.subtotalMinor, basket.currency)],
          [
            'Hold expires',
            basket.holdExpiresAt
              ? `${instant(basket.holdExpiresAt)} (the places are released then)`
              : 'No hold',
          ],
        ]}
      />
      <section className="rf-panel" aria-labelledby="lines-title">
        <h3 id="lines-title">Participants and offerings</h3>
        {basket.lines.length === 0 ? (
          <p>No lines yet. Add each participant with the offering they register for.</p>
        ) : (
          <ul className="list" aria-label="Basket lines">
            {basket.lines.map((line) => (
              <LineItem key={line.id} basket={basket} line={line} />
            ))}
          </ul>
        )}
        {waitingOn(basket, SIGNED_IN_THE_APP).length > 0 ? (
          <CheckAgain
            waivers={waitingOn(basket, ['accept_waiver'])}
            checking={checking}
            onCheck={onCheck}
          />
        ) : null}
        {basket.status === 'open' ? <AddLine basket={basket} /> : null}
      </section>
      {basket.holds.length > 0 ? (
        <section className="rf-panel" aria-labelledby="holds-title">
          <h3 id="holds-title">Capacity holds</h3>
          <ul className="list" aria-label="Capacity holds">
            {basket.holds.map((h) => (
              <li key={h.id}>
                <div className="row-text">
                  <StatusBadge {...HOLD_STATUS[h.status]} />
                  <span className="caption" data-pool-id={h.poolId}>
                    {h.quantity === 1 ? '1 place' : `${h.quantity} places`} held · expires{' '}
                    {instant(h.expiresAt)}
                    {h.status === 'active' && new Date(h.expiresAt) <= now
                      ? ' (expiry reached; the server decides)'
                      : ''}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {basket.status === 'open' && basket.lines.length > 0 ? (
        <div className="rf-actions">
          {basket.approvalPending ? (
            // SPK-REG-007: held places run out in minutes, an approval may take days.
            <p>
              A registration here still needs approval, and it cannot be paid before that. Held
              places are released after a few minutes, so wait for the{' '}
              <Link to="/registrations/queue">approval</Link> first, then hold the places and take
              the payment. The approval is kept if the places run out.
            </p>
          ) : null}
          <Button
            variant={basket.approvalPending ? 'secondary' : 'primary'}
            busy={hold.isProcessing}
            disabled={!online}
            onClick={() =>
              hold
                .submit({ path: { id: basket.id }, body: { expectedRevision: basket.revision } })
                .catch(() => undefined)
            }
          >
            Hold the places
          </Button>
        </div>
      ) : null}
      <CommandError error={hold.error} onReload={reload} />
      <DeskReservationPanel basket={basket} />
      {PRICED_STATUSES.includes(basket.status) ? <PriceAndPay basket={basket} /> : null}
      {live ? (
        <details className="rf-panel">
          <summary>Release the basket</summary>
          <form
            noValidate
            aria-label="Release the basket"
            onSubmit={(event) => {
              event.preventDefault();
              if (!releaseReason.trim()) return;
              release
                .submit({
                  path: { id: basket.id },
                  body: { reason: releaseReason.trim(), expectedRevision: basket.revision },
                })
                .catch(() => undefined);
            }}
          >
            <TextArea
              label="Reason for releasing"
              required
              value={releaseReason}
              onChange={setReleaseReason}
            />
            <Button
              type="submit"
              variant="secondary"
              busy={release.isProcessing}
              disabled={!online || !releaseReason.trim()}
            >
              Release the basket and its holds
            </Button>
            <CommandError error={release.error} onReload={reloadAfterRelease} />
          </form>
        </details>
      ) : null}
      <OfflineCaption action="changing the basket" />
    </>
  );
}

export function AssistedRegistrationScreen() {
  const { basketId } = useParams();
  const basket = useApiQuery({
    path: '/baskets/{id}',
    request: { path: { id: basketId ?? '' } },
    enabled: basketId !== undefined,
    refetchOnWindowFocus: 'always',
  });
  if (basketId === undefined) {
    return (
      <section aria-labelledby="assisted-title" className="grow">
        <span className="eyebrow">Grow · Registrations · At the desk</span>
        <h2 id="assisted-title">Assisted registration</h2>
        <SectionNav label="Registrations and waitlists" links={REGISTRATION_LINKS} />
        <StartBasket />
      </section>
    );
  }
  return (
    <section aria-labelledby="assisted-title" className="grow">
      {/* SPK-UX-009: the region keeps its name and the area navigation in every state. */}
      <span className="eyebrow">Grow · Registrations · At the desk</span>
      <h2 id="assisted-title">Assisted registration</h2>
      <SectionNav label="Registrations and waitlists" links={REGISTRATION_LINKS} />
      <QueryBoundary
        query={basket}
        label="the basket"
        empty={{ title: '', description: '' }}
        unavailableOffline={['adding lines', 'holding places', 'pricing', 'checking out']}
      >
        {(data) => (
          <BasketView
            basket={data}
            checking={basket.isFetching}
            onCheck={() => void basket.refetch()}
          />
        )}
      </QueryBoundary>
    </section>
  );
}
