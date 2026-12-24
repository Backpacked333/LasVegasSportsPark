/**
 * Staff S 4a: the front desk sale at the tablet (rail › Sell, or "Take payment" on a household;
 * SPK-PAY-002, SPK-PAY-004, SPK-PAY-009, SPK-PAY-012, §4.9, §4.11). Route:
 * `/finance/point-of-sale/desk`, `?household=<id>` with a family chosen.
 *
 * - With a family chosen, "Owed by this family" comes first: their children's fees, their own, the
 *   fee of a team an adult captains or a share of it asked of them (`desk-owed.ts`), and above them
 *   the places they reserved and pay for at the desk (`GET /v1/desk-reservations`). Tapping a fee
 *   adds it with the amount asked for, which may be lowered for a part payment.
 * - The family's credit is applied by itself against the family's own fees and shown as a line
 *   (`POST /v1/credits/{id}/redeem`, at payment). A team fee is paid with money, because a share
 *   counts as paid by what its payer paid.
 * - Fees are settled with a desk tender each (`POST /v1/cash-tenders`): cash, a check or a card on
 *   the complex's own terminal, with the check or slip number the money is found again by. They
 *   need no register and no switch. Afterwards the receipt is shown to print.
 * - Items for sale, the register and card charges are there only while the point of sale is turned
 *   on (DEC-016): a register sale (`POST /v1/pos-sales`, lines, then one tender), paid by cash or
 *   card; the register takes no checks.
 * - Money is never optimistic: the buttons wait for the service and the cart is locked meanwhile,
 *   and stays locked after an unknown answer, where only the same request may be sent again. What
 *   was recorded before a later part failed leaves the cart, so it is never taken twice.
 * - "Charge card" (items only): a card tender on the sale through the payment provider, offered
 *   only where its card entry exists (development builds; DEC-019 pending for release).
 * - "Paid" is only what the API answered (SPK-PAY-007, §4.11): a sale it returns `paid`. A card the
 *   processor has not answered (`unknown`, or still processing) reads "Waiting for the card
 *   processor" with the sale to follow, never "Paid", and offers no receipt (an unpaid sale has
 *   none); a declined card says so and the sale stays open. Nothing else is taken (no credit, no
 *   fee) until then.
 */
import type { Schema } from '@sportspark/api-client';
import { Suspense, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { useHomeTimeZone } from '../../../api/facility-directory';
import { usePermissions } from '../../../api/permissions';
import { useApiQuery } from '../../../api/useApiQuery';
import { useKeyedCommands } from '../../../features/operations/commands';
import { useOperatingFacility } from '../../../features/operations/context';
import { CommandError } from '../../../features/operations/feedback';
import { formatMoney } from '../../../features/operations/format';
import { DevCardMethodPicker } from '../../../features/pos-access-accounting/dev';
import { PersonSearch } from '../../../features/operations/PersonSearch';
import { useInstant } from '../../../features/registration-finance/facilities';
import { DeskReceipt } from '../../../features/registration-finance/DeskReceipt';
import { deskCode } from '../../../features/registration-finance/DeskReservation';
import { amountText, parseMoneyInput } from '../../../features/registration-finance/format';
import { OfflineCaption, useOnline } from '../../../features/registration-finance/offline';
import { LockedNote, outcomePending } from '../../../features/registration-finance/sameRequest';
import { useMayTakePayment } from '../../../features/registration-finance/TakePayment';
import { TenderFields, useTender } from '../../../features/registration-finance/TenderFields';
import '../../../features/registration-finance/registration-finance.css';
import { useApi, useNow } from '../../../providers/AppProviders';
import { Icon, type IconName } from '../../../ui/Icon';
import { DeskAvatar } from '../../arrival/desk/DeskAvatar';
import { feeLabel, useOwedFees, type OwedFee } from './desk-owed';
import { POS_PATHS } from './paths';
import './desk-sale.css';

type CashTender = Schema<'CashTender'>;
type Product = Schema<'PosProduct'>;
type Person = Schema<'Person'>;
type PosSale = Schema<'PosSale'>;

/** What the API recorded so far for this cart, one command at a time. */
interface Recorded {
  /** Everything taken now: fees and items, without the credit. */
  total: number;
  creditMinor: number;
  saleId: string | null;
  tenders: CashTender[];
  /** What each tender paid, in the family's words. */
  labels: string[];
}

/** One command of a payment and what its answer means for the cart; false ends the payment. */
interface Step {
  key: string;
  send: () => Promise<unknown>;
  done: (made: unknown) => boolean | void;
}

const NOTHING_RECORDED: Recorded = {
  total: 0,
  creditMinor: 0,
  saleId: null,
  tenders: [],
  labels: [],
};

const HOW: Record<Schema<'CashTenderKind'>, string> = {
  cash: 'cash',
  check: 'check',
  external_terminal: 'card on your terminal',
};

/** What the desk says after the buttons: only the API's `paid` reads as paid (SPK-PAY-007). */
type Outcome =
  | ({ kind: 'paid'; how: string } & Recorded)
  | { kind: 'waiting'; total: number; saleId: string }
  | { kind: 'declined'; total: number; saleId: string; reason: string | null };

/**
 * The desk's outcome of a card tender, from the sale the API returned: `paid` only when the sale
 * is; a card tender still pending (processing, or `unknown` after a timeout) is waiting for the
 * processor; a failed one is declined. Exported for its test.
 */
export function cardOutcome(sale: PosSale): 'paid' | 'waiting' | 'declined' {
  if (sale.status !== 'open') return sale.status === 'paid' ? 'paid' : 'waiting';
  const cards = sale.tenders.filter((t) => t.kind === 'card');
  const last = cards[cards.length - 1];
  if (last && last.status === 'failed') return 'declined';
  return 'waiting';
}

type Chip = 'owed' | 'service' | 'concession' | 'merchandise' | 'custom';
const CHIPS: { id: Chip; label: string }[] = [
  { id: 'owed', label: 'Owed by this family' },
  { id: 'service', label: 'Drop-in' },
  { id: 'concession', label: 'Snack bar' },
  { id: 'merchandise', label: 'Gear' },
  { id: 'custom', label: 'Custom amount' },
];
const KIND_ICON: Record<Product['kind'], IconName> = {
  service: 'confirmation_number',
  concession: 'local_drink',
  merchandise: 'checkroom',
};
const KIND_LABEL: Record<Product['kind'], string> = {
  service: 'Drop-in',
  concession: 'Snack bar',
  merchandise: 'Gear',
};
const WEEK = 7 * 86_400_000;

export function DeskSalePage() {
  const [params, setParams] = useSearchParams();
  const householdId = params.get('household');
  const facility = useOperatingFacility();
  const home = useHomeTimeZone();
  const dueZone = facility.timezone ?? home;
  const api = useApi();
  const instant = useInstant();
  const now = useNow(60_000);
  const online = useOnline();
  // The switch is about selling items (DEC-016); taking a fee at the desk never needs it.
  const selling = usePermissions().isCapabilityEnabled('point_of_sale') === true;
  const mayTake = useMayTakePayment();
  const tender = useTender();
  const household = useApiQuery({
    path: '/households/{id}',
    request: { path: { id: householdId ?? '' } },
    enabled: householdId !== null,
  });
  const [members, setMembers] = useState<Person[] | null>(null);
  const memberKey = household.data?.members.map((m) => m.personId).join(',') ?? '';
  useEffect(() => {
    if (!memberKey) return;
    void Promise.all(
      memberKey.split(',').map((id) => api.get('/people/{id}', { path: { id } }).catch(() => null)),
    ).then((people) => setMembers(people.filter((p) => p !== null) as Person[]));
  }, [api, memberKey]);
  const adults = (members ?? []).filter((p) => p.kind === 'adult');
  const children = (members ?? []).filter((p) => p.kind === 'child');
  const payer = adults[0] ?? null;

  // Owed by this family: every member's open fees, a child's league fee included, as the family's
  // own app counts them (tour issue 6), and the team fees an adult pays for.
  const owedFees = useOwedFees(members);
  const owed = owedFees.fees;
  // SPK-REG-006: a place reserved in the app is paid on its registration, not here.
  const reservations = useApiQuery({
    path: '/desk-reservations',
    request: { query: { q: payer?.familyName ?? '', limit: 20 } },
    enabled: payer !== null,
  });
  const reserved = (reservations.data?.items ?? []).filter(
    (r) => r.payer !== null && adults.some((a) => a.id === r.payer?.personId),
  );
  const credits = useApiQuery({
    path: '/credits',
    request: { query: { ownerPersonId: payer?.id ?? '', limit: 20 } },
    enabled: payer !== null,
  });
  const products = useApiQuery({
    path: '/pos-products',
    request: { query: { facilityId: facility.facilityId ?? '', status: 'active', limit: 100 } },
    enabled: selling && facility.facilityId !== null,
  });
  const registers = useApiQuery({
    path: '/pos-registers',
    request: { query: { facilityId: facility.facilityId ?? '', limit: 20 } },
    enabled: selling && facility.facilityId !== null,
  });
  const openSession = registers.data?.items.find((r) => r.openSessionId)?.openSessionId ?? null;

  const credit = (credits.data?.items ?? []).filter(
    (c) => c.status === 'active' && c.remainingMinor > 0 && c.permittedUses.includes('obligation'),
  );
  const creditMinor = credit.reduce((sum, c) => sum + c.remainingMinor, 0);

  const [picked, setChip] = useState<Chip>(householdId ? 'owed' : 'service');
  const chip: Chip = selling ? picked : 'owed';
  const [search, setSearch] = useState('');
  const [fees, setFees] = useState<string[]>([]);
  const [qty, setQty] = useState<Record<string, number>>({});
  const [token, setToken] = useState('');
  const [picking, setPicking] = useState(householdId === null);
  const [paid, setPaid] = useState<Outcome | null>(null);
  // Amounts typed for a part payment; the amount asked for otherwise.
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [amountErrors, setAmountErrors] = useState<Record<string, string>>({});
  // The ref is what the running payment adds to; the state is what the cart says meanwhile.
  const recorded = useRef<Recorded>(NOTHING_RECORDED);
  const [soFar, setSoFar] = useState<Recorded>(NOTHING_RECORDED);
  const record = (next: Partial<Recorded>) => {
    recorded.current = { ...recorded.current, ...next };
    setSoFar(recorded.current);
  };
  /** A payment being sent, or the part of it that waits for "Try again". */
  const running = useRef(false);
  const waiting = useRef<{ steps: Step[]; how: string } | null>(null);
  const commands = useKeyedCommands({
    invalidate: [
      ['api', '/obligations'],
      ['api', '/cash-tenders'],
      ['api', '/credits'],
      ['api', '/people/{id}/money-summary'],
    ],
  });

  const chosenFees = owed.filter((f) => fees.includes(f.key) && !f.onItsWay);
  const typedMinor = (f: OwedFee): number | null => {
    const typed = amounts[f.key];
    return typed === undefined
      ? f.amountMinor
      : parseMoneyInput(typed, f.obligation.totals.currency);
  };
  const feeMinor = (f: OwedFee): number => typedMinor(f) ?? 0;
  const productList = products.data?.items ?? [];
  const chosenProducts = productList.filter((p) => (qty[p.id] ?? 0) > 0);
  const feesMinor = chosenFees.reduce((s, f) => s + feeMinor(f), 0);
  const productsMinor = chosenProducts.reduce((s, p) => s + p.priceMinor * (qty[p.id] ?? 0), 0);
  const takesCredit = (f: OwedFee) => f.obligation.debtor.kind === 'person';
  const appliedCredit = Math.min(
    creditMinor,
    chosenFees.filter(takesCredit).reduce((s, f) => s + feeMinor(f), 0),
  );
  const totalMinor = feesMinor - appliedCredit + productsMinor;
  const currency =
    chosenProducts[0]?.currency ?? chosenFees[0]?.obligation.totals.currency ?? 'USD';
  const failures = commands.failures();
  const uncertain = failures.find(([, error]) => outcomePending(error))?.[1] ?? null;
  const busy = commands.anyPending || uncertain !== null;

  const visible = (() => {
    const term = search.trim().toLowerCase();
    const match = (text: string) => term === '' || text.toLowerCase().includes(term);
    if (chip === 'owed') return { fees: owed.filter((f) => match(feeLabel(f))), items: [] };
    if (chip === 'custom') return { fees: [], items: [] };
    return {
      fees: term ? owed.filter((f) => match(feeLabel(f))) : [],
      items: productList.filter((p) => p.kind === chip && match(p.name)),
    };
  })();

  const childOf = ({ obligation }: OwedFee): Person | null =>
    obligation.debtor.kind === 'team_entry'
      ? null
      : (children.find((c) => obligation.debtor.personId === c.id) ??
        children.find((c) => new RegExp(`\\b${c.givenName}\\b`).test(obligation.description)) ??
        null);

  /** A fee's payment is in the books: it leaves the cart and is on the receipt. */
  const settled = (fee: OwedFee, taken: CashTender) => {
    record({
      total: recorded.current.total + taken.amountMinor,
      tenders: [...recorded.current.tenders, taken],
      labels: [...recorded.current.labels, feeLabel(fee)],
    });
    setFees((prev) => prev.filter((key) => key !== fee.key));
  };
  /** An empty cart: nothing chosen, nothing recorded, nothing waiting to be sent again. */
  const startOver = () => {
    record(NOTHING_RECORDED);
    waiting.current = null;
    setFees([]);
    setQty({});
    setAmounts({});
    setAmountErrors({});
    commands.reset();
    tender.clear();
  };
  const finish = (how: string) => {
    setPaid({ kind: 'paid', how, ...recorded.current });
    startOver();
  };

  /** Sends the steps in order; the first without an answer to go on with ends or pauses it. */
  const send = async (steps: Step[], how: string, again = false) => {
    if (running.current) return;
    running.current = true;
    waiting.current = null;
    try {
      for (const [i, step] of steps.entries()) {
        const made = await (again && i === 0 ? commands.resend(step.key) : step.send());
        if (!made) {
          waiting.current = { steps: steps.slice(i), how };
          return;
        }
        if (step.done(made) === false) return;
      }
      finish(how);
    } finally {
      running.current = false;
    }
  };
  /** The same request again, then the rest of what was agreed. */
  const sendAgain = () => {
    if (waiting.current) void send(waiting.current.steps, waiting.current.how, true);
  };

  const pay = (card: boolean) => {
    const wrong: Record<string, string> = {};
    for (const f of chosenFees) {
      const typed = typedMinor(f);
      const left = f.obligation.totals.remainingMinor;
      if (typed === null) wrong[f.key] = 'Enter an amount above zero.';
      else if (typed > left)
        wrong[f.key] = `Only ${formatMoney(left, f.obligation.totals.currency)} is still owed.`;
    }
    setAmountErrors(wrong);
    // Nothing is left to take when the credit covers it all; otherwise how it was paid is needed.
    const taken = card || totalMinor === 0 ? null : tender.check();
    if (Object.keys(wrong).length > 0 || nothing || running.current) return;
    if (!card && totalMinor > 0 && !taken) return;
    if (taken?.tenderKind === 'check' && chosenProducts.length > 0) return;
    if (chosenProducts.length > 0 && !openSession) return;
    commands.reset();
    const steps: Step[] = [];

    // 1. Products: a register sale, its lines, then one tender for its total.
    let sale: PosSale | null = null;
    const current = () => sale as PosSale;
    if (chosenProducts.length > 0 && openSession) {
      const keep = (made: unknown) => {
        sale = made as PosSale;
      };
      steps.push({
        key: 'sale',
        send: () =>
          commands.run('sale', 'post', '/pos-sales', {
            body: {
              registerSessionId: openSession,
              ...(payer ? { customerPersonId: payer.id } : {}),
            },
          }),
        done: keep,
      });
      for (const product of chosenProducts) {
        steps.push({
          key: `line|${product.id}`,
          send: () =>
            commands.run(`line|${product.id}`, 'post', '/pos-sales/{id}/lines', {
              path: { id: current().id },
              body: {
                productId: product.id,
                quantity: qty[product.id] ?? 1,
                expectedRevision: current().revision,
              },
            }),
          done: keep,
        });
      }
      steps.push({
        key: 'tender',
        send: () =>
          commands.run('tender', 'post', '/pos-sales/{id}/tenders', {
            path: { id: current().id },
            body: {
              amountMinor: current().remainingMinor,
              expectedRevision: current().revision,
              ...(card
                ? { kind: 'card' as const, paymentMethodToken: token }
                : taken?.tenderKind === 'external_terminal'
                  ? {
                      kind: 'external' as const,
                      evidence: { reference: taken.evidence.reference },
                    }
                  : { kind: 'cash' as const }),
            },
          }),
        done: (made) => {
          const tendered = made as PosSale;
          setQty({});
          // SPK-PAY-007, §4.11: a card is paid only when the API says the sale is. A timed-out
          // card (`unknown`) or one still processing waits for the processor.
          if (card && tendered.status !== 'paid') {
            const failed = [...tendered.tenders].reverse().find((t) => t.kind === 'card');
            setPaid(
              cardOutcome(tendered) === 'declined'
                ? {
                    kind: 'declined',
                    total: productsMinor,
                    saleId: tendered.id,
                    reason: failed?.failureReason ?? null,
                  }
                : { kind: 'waiting', total: productsMinor, saleId: tendered.id },
            );
            return false;
          }
          record({ total: recorded.current.total + productsMinor, saleId: tendered.id });
          return true;
        },
      });
    }

    // 2. The family credit against their own fees, oldest fee first.
    let left = appliedCredit;
    const creditLeft = new Map(credit.map((c) => [c.id, c.remainingMinor]));
    const dueOf = new Map(chosenFees.map((f) => [f.key, feeMinor(f)]));
    for (const f of chosenFees.filter(takesCredit)) {
      for (const c of credit) {
        const due = dueOf.get(f.key) ?? 0;
        const use = Math.min(left, due, creditLeft.get(c.id) ?? 0);
        if (use <= 0) continue;
        left -= use;
        creditLeft.set(c.id, (creditLeft.get(c.id) ?? 0) - use);
        dueOf.set(f.key, due - use);
        steps.push({
          key: `redeem|${f.key}|${c.id}`,
          send: () =>
            commands.run(`redeem|${f.key}|${c.id}`, 'post', '/credits/{id}/redeem', {
              path: { id: c.id },
              body: { obligationId: f.obligation.id, amountMinor: use },
            }),
          done: () => {
            record({ creditMinor: recorded.current.creditMinor + use });
            // If a later step fails, what is left to take is what the credit did not pay.
            if (due - use === 0) setFees((prev) => prev.filter((key) => key !== f.key));
            else
              setAmounts((prev) => ({
                ...prev,
                [f.key]: amountText(due - use, f.obligation.totals.currency),
              }));
          },
        });
      }
    }

    // 3. What the fees still owe: a desk tender each, all paid the same way.
    for (const f of chosenFees) {
      const due = dueOf.get(f.key) ?? 0;
      if (due <= 0 || !taken) continue;
      steps.push({
        key: `fee|${f.key}`,
        send: () =>
          commands.run(`fee|${f.key}`, 'post', '/cash-tenders', {
            body: {
              obligationId: f.obligation.id,
              ...taken,
              amountMinor: due,
              currency: f.obligation.totals.currency,
              ...(f.payer ? { payerPersonId: f.payer.id } : {}),
              ...(f.share ? { contributionRequestId: f.share.id } : {}),
            },
          }),
        done: (made) => settled(f, made as CashTender),
      });
    }
    void send(steps, card ? 'card' : taken ? HOW[taken.tenderKind] : 'family credit');
  };

  const familyName = household.data?.name ?? null;
  const nothing = chosenFees.length === 0 && productsMinor === 0;
  // A card through the provider pays for items only, where its card entry exists.
  const cardOffered = chosenProducts.length > 0 && feesMinor === 0 && DevCardMethodPicker !== null;
  const cardNeeds = !payer
    ? 'Choose the family to charge a card.'
    : !token
      ? 'Choose the card method above.'
      : null;
  const checkForItems = chosenProducts.length > 0 && tender.kind === 'check';
  const needsRegister = chosenProducts.length > 0 && !openSession;

  return (
    <section className="ds" aria-labelledby="ds-title">
      <h1 id="ds-title" className="ops-sr">
        {selling ? 'Front desk sale' : 'Take a payment'}
      </h1>
      <div className="ds-main">
        <div className="ds-top">
          <label className="ds-search">
            <Icon name="search" />
            <input
              aria-label={selling ? 'Search items, fees, programs' : 'Search fees'}
              placeholder={selling ? 'Search items, fees, programs' : 'Search fees'}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <button
            type="button"
            className="ds-scan"
            disabled={busy}
            onClick={() => setPicking(true)}
          >
            <Icon name="qr_code_scanner" />
            Scan
          </button>
        </div>
        {selling ? (
          <div className="ds-chips" role="tablist" aria-label="What to sell">
            {CHIPS.filter((c) => c.id !== 'owed' || payer).map((c) => (
              <button
                key={c.id}
                type="button"
                role="tab"
                aria-selected={chip === c.id}
                onClick={() => setChip(c.id)}
              >
                {c.label}
              </button>
            ))}
          </div>
        ) : null}
        {chip === 'owed' && !payer ? (
          <div className="ds-note">
            <p>
              Choose the family to see what they owe. A family that reserved a place in the app is
              under <Link to="/registrations/waiting-to-pay">Waiting to pay</Link>, by name or code.
            </p>
          </div>
        ) : null}
        {chip === 'owed' && reserved.length > 0 ? (
          <ul className="ds-reserved" aria-label="Reserved places to pay for">
            {reserved.map((r) => (
              <li key={r.id}>
                <span>
                  <b>
                    {r.participants.map((p) => `${p.displayName}, ${p.offeringName}`).join('; ')}
                  </b>
                  <span className="caption">
                    Reserved, code {deskCode(r.code)}. Pay by {instant(r.payBy)}.
                  </span>
                </span>
                <Link to={`/registrations/assisted/${r.basketId}`}>Take the payment</Link>
              </li>
            ))}
          </ul>
        ) : null}
        {chip === 'custom' ? (
          <div className="ds-note">
            <p>
              A custom amount is an open-amount line on the register&apos;s sale page: above your
              ceiling a second person approves it.
            </p>
            {openSession ? (
              <Link to={POS_PATHS.session(openSession)}>Open the register to start a sale</Link>
            ) : (
              <Link to={POS_PATHS.base}>Open a register first</Link>
            )}
          </div>
        ) : (
          <div className="ds-tiles">
            {visible.fees.map((f) => {
              const o = f.obligation;
              const chosen = chosenFees.includes(f);
              const child = childOf(f);
              const due = new Date(o.dueAt);
              const soon = due.getTime() - now.getTime() <= WEEK;
              const label = feeLabel(f);
              return (
                <button
                  key={f.key}
                  type="button"
                  className="ds-tile"
                  aria-pressed={chosen}
                  disabled={busy || f.onItsWay || !mayTake}
                  onClick={() =>
                    setFees((prev) =>
                      prev.includes(f.key) ? prev.filter((k) => k !== f.key) : [...prev, f.key],
                    )
                  }
                >
                  <span className="ds-tile-kind">
                    {child ? (
                      <DeskAvatar
                        personId={child.id}
                        name={`${child.givenName} ${child.familyName}`}
                        size={26}
                      />
                    ) : (
                      <span className="ds-tile-icon">
                        <Icon name="receipt_long" size={18} />
                      </span>
                    )}
                    {f.share && f.payer
                      ? `${f.payer.givenName}'s share`
                      : o.debtor.kind === 'team_entry'
                        ? 'Team fee'
                        : (child?.givenName ?? 'Fee')}
                  </span>
                  <b className="ds-tile-name">
                    {child ? label.replace(new RegExp(` · ${child.givenName}$`), '') : label}
                  </b>
                  <span className="ds-tile-meta" data-tone={soon ? 'warning' : undefined}>
                    {f.onItsWay
                      ? 'A card payment is on its way. Do not take another.'
                      : `${soon ? '▲ ' : ''}Due ${new Intl.DateTimeFormat('en-US', {
                          month: 'short',
                          day: 'numeric',
                          // The facility's day, the day the family's app shows (tour issue 5).
                          ...(dueZone ? { timeZone: dueZone } : {}),
                        }).format(due)}`}
                  </span>
                  <b className="ds-tile-price">
                    {formatMoney(f.amountMinor, o.totals.currency)}
                    {f.amountMinor < o.totals.remainingMinor ? (
                      <span className="caption">
                        {' '}
                        of {formatMoney(o.totals.remainingMinor, o.totals.currency)}
                      </span>
                    ) : null}
                  </b>
                  {chosen ? (
                    <span className="ds-tile-check" aria-hidden="true">
                      <Icon name="check" size={16} />
                    </span>
                  ) : null}
                </button>
              );
            })}
            {visible.items.map((p) => {
              const count = qty[p.id] ?? 0;
              return (
                <button
                  key={p.id}
                  type="button"
                  className="ds-tile"
                  aria-pressed={count > 0}
                  aria-label={`${p.name}, ${formatMoney(p.priceMinor, p.currency)}${count > 0 ? `, ${count} in the cart` : ''}`}
                  disabled={busy}
                  onClick={() => setQty((prev) => ({ ...prev, [p.id]: (prev[p.id] ?? 0) + 1 }))}
                >
                  <span className="ds-tile-kind">
                    <span className="ds-tile-icon">
                      <Icon name={KIND_ICON[p.kind]} size={18} />
                    </span>
                    {KIND_LABEL[p.kind]}
                  </span>
                  <b className="ds-tile-name">{p.name}</b>
                  <span className="ds-tile-meta">{p.sku}</span>
                  <b className="ds-tile-price">{formatMoney(p.priceMinor, p.currency)}</b>
                  {count > 0 ? (
                    <span className="ds-tile-count" aria-hidden="true">
                      ×{count}
                    </span>
                  ) : null}
                </button>
              );
            })}
            {chip === 'owed' && payer && owedFees.failed ? (
              <p className="caption" role="alert">
                Some of what this family owes could not be read.{' '}
                <button
                  type="button"
                  className="ds-text"
                  onClick={() => void owedFees.reread().catch(() => undefined)}
                >
                  Try again
                </button>
              </p>
            ) : chip === 'owed' && payer && owedFees.ready && owed.length === 0 ? (
              <p className="caption">Nothing owed by this family.</p>
            ) : null}
            {chip !== 'owed' && products.data && visible.items.length === 0 ? (
              <p className="caption">No items here yet.</p>
            ) : null}
            {(chip === 'owed' && !owedFees.ready && payer) || (chip !== 'owed' && !products.data)
              ? [0, 1, 2].map((i) => (
                  <span key={i} className="ds-tile ds-skeleton" aria-hidden="true" />
                ))
              : null}
          </div>
        )}
      </div>
      <aside className="ds-cart" aria-label="Cart" aria-busy={busy || undefined}>
        <header className="ds-family">
          {picking || !payer ? (
            <div className="ds-picker">
              <PersonSearch
                label="Choose the family"
                chooseLabel="Choose"
                onChoose={(person) => {
                  void api
                    .get('/people/{id}/authority', { path: { id: person.id } })
                    .then((a) => {
                      const h = a.households[0];
                      if (h) {
                        setParams({ household: h.id });
                        if (h.id !== householdId) setMembers(null);
                        setPaid(null);
                        startOver();
                        setChip('owed');
                      }
                      setPicking(false);
                    })
                    .catch(() => setPicking(false));
                }}
              />
            </div>
          ) : (
            <>
              <DeskAvatar
                personId={payer.id}
                name={`${payer.givenName} ${payer.familyName}`}
                size={44}
              />
              <span className="ds-family-text">
                <b>{familyName}</b>
                <span className="caption">
                  {payer.givenName}
                  {creditMinor > 0 ? ` · ${formatMoney(creditMinor, currency)} credit` : ''}
                </span>
              </span>
              <button
                type="button"
                className="ds-text"
                disabled={busy}
                onClick={() => setPicking(true)}
              >
                Change
              </button>
            </>
          )}
        </header>
        {paid?.kind === 'paid' ? (
          <div className="ds-paid" role="status">
            <Icon name="check_circle" size={40} />
            <b>
              Paid {formatMoney(paid.total || paid.creditMinor, currency)} by {paid.how}
            </b>
            {paid.total > 0 && paid.creditMinor > 0 ? (
              <span>And {formatMoney(paid.creditMinor, currency)} of family credit was used.</span>
            ) : null}
            {paid.tenders.length > 0 || paid.creditMinor > 0 ? (
              <span>Fees paid here show as paid in the family&apos;s app.</span>
            ) : null}
            {paid.tenders.length > 0 ? (
              <DeskReceipt tenders={paid.tenders} description={paid.labels} />
            ) : null}
            {paid.saleId ? (
              <span>
                <Link to={POS_PATHS.receipt(paid.saleId)}>
                  {paid.tenders.length > 0 ? 'Open the receipt for the items' : 'Open the receipt'}
                </Link>
              </span>
            ) : null}
            <button type="button" className="ds-text" onClick={() => setPaid(null)}>
              {selling ? 'New sale' : 'New payment'}
            </button>
          </div>
        ) : paid?.kind === 'waiting' ? (
          <div className="ds-paid" role="status" data-tone="pending">
            <Icon name="hourglass_empty" size={40} />
            <b>Waiting for the card processor · {formatMoney(paid.total, currency)}</b>
            <span>
              The card processor has not answered, so nothing is paid yet and there is no receipt.
              The sale stays open until the answer comes; do not charge the card again.{' '}
              <Link to={POS_PATHS.sale(paid.saleId)}>Follow the sale</Link>
            </span>
            <button type="button" className="ds-text" onClick={() => setPaid(null)}>
              New sale
            </button>
          </div>
        ) : paid?.kind === 'declined' ? (
          <div className="ds-paid" role="alert" data-tone="danger">
            <Icon name="error" size={40} />
            <b>The card was not charged · {formatMoney(paid.total, currency)}</b>
            <span>
              {paid.reason ? `${paid.reason}. ` : ''}The sale stays open and unpaid; take another
              payment on it. <Link to={POS_PATHS.sale(paid.saleId)}>Open the sale</Link>
            </span>
            <button type="button" className="ds-text" onClick={() => setPaid(null)}>
              New sale
            </button>
          </div>
        ) : (
          <ul className="ds-lines" aria-label="In the cart">
            {chosenFees.map((f) => (
              <li key={f.key} className="ds-fee">
                <span>{feeLabel(f)}</span>
                <span className="ds-amount">
                  <input
                    inputMode="decimal"
                    aria-label={`Amount for ${feeLabel(f)} (${f.obligation.totals.currency})`}
                    aria-invalid={amountErrors[f.key] ? true : undefined}
                    aria-describedby={amountErrors[f.key] ? `ds-amount-${f.key}` : undefined}
                    disabled={busy}
                    value={
                      amounts[f.key] ?? amountText(f.amountMinor, f.obligation.totals.currency)
                    }
                    onChange={(event) => {
                      const typed = event.target.value;
                      setAmounts((prev) => ({ ...prev, [f.key]: typed }));
                    }}
                  />
                </span>
                {amountErrors[f.key] ? (
                  <span className="rf-error" id={`ds-amount-${f.key}`}>
                    {amountErrors[f.key]}
                  </span>
                ) : null}
              </li>
            ))}
            {chosenProducts.map((p) => (
              <li key={p.id}>
                <span>{p.name}</span>
                <span className="ds-stepper">
                  <button
                    type="button"
                    aria-label={`One less ${p.name}`}
                    disabled={busy}
                    onClick={() =>
                      setQty((prev) => ({ ...prev, [p.id]: Math.max(0, (prev[p.id] ?? 0) - 1) }))
                    }
                  >
                    −
                  </button>
                  <span>{qty[p.id]}</span>
                  <button
                    type="button"
                    aria-label={`One more ${p.name}`}
                    disabled={busy}
                    onClick={() => setQty((prev) => ({ ...prev, [p.id]: (prev[p.id] ?? 0) + 1 }))}
                  >
                    +
                  </button>
                </span>
                <b>{formatMoney(p.priceMinor * (qty[p.id] ?? 0), p.currency)}</b>
              </li>
            ))}
            {appliedCredit > 0 ? (
              <li className="ds-credit">
                <span>Family credit</span>
                <b>−{formatMoney(appliedCredit, currency)}</b>
              </li>
            ) : null}
            {nothing ? <li className="caption">Tap an item or a fee to add it.</li> : null}
          </ul>
        )}
        {!paid && !mayTake ? (
          <p className="ds-pay caption">Your role cannot take payments.</p>
        ) : null}
        {!paid && mayTake ? (
          <form
            className="ds-pay"
            aria-label="Take the payment"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              pay(false);
            }}
          >
            <div className="ds-total">
              <span>Total</span>
              <b>{formatMoney(totalMinor, currency)}</b>
            </div>
            {needsRegister ? (
              <p className="caption">
                Items need an open register. <Link to={POS_PATHS.base}>Open one</Link>.
              </p>
            ) : null}
            {nothing ? null : (
              <>
                {totalMinor > 0 ? (
                  <fieldset className="rf-plain" disabled={busy}>
                    <TenderFields tender={tender} buttons />
                  </fieldset>
                ) : (
                  <p className="caption">The family credit covers it. Nothing is left to take.</p>
                )}
                {checkForItems ? (
                  <p role="alert">
                    The register takes no checks for items. Take the items by cash or card, and the
                    fees by check on their own.
                  </p>
                ) : null}
                <button
                  type="submit"
                  className="ds-button ds-primary"
                  disabled={busy || !online || needsRegister || checkForItems}
                  aria-busy={commands.anyPending || undefined}
                >
                  {commands.anyPending ? (
                    <span className="button-spinner" aria-hidden="true" />
                  ) : (
                    <Icon name="payments" />
                  )}
                  {totalMinor > 0
                    ? `Record the payment · ${formatMoney(totalMinor, currency)}`
                    : 'Use the family credit'}
                </button>
                <OfflineCaption action="taking a payment" />
              </>
            )}
            {cardOffered && DevCardMethodPicker ? (
              <>
                <Suspense fallback={null}>
                  <DevCardMethodPicker value={token} onChange={setToken} disabled={busy} />
                </Suspense>
                <button
                  type="button"
                  className="ds-button ds-secondary"
                  disabled={busy || !online || cardNeeds !== null || needsRegister}
                  onClick={() => pay(true)}
                >
                  <Icon name="credit_card" />
                  Charge card · {formatMoney(totalMinor, currency)}
                </button>
                {cardNeeds ? <p className="caption">{cardNeeds}</p> : null}
              </>
            ) : null}
            {soFar.total > 0 || soFar.creditMinor > 0 ? (
              <p role="status">
                Already recorded, do not take it again:{' '}
                {[
                  ...soFar.tenders.map(
                    (t, n) =>
                      `${soFar.labels[n] ?? 'Fee'} ${formatMoney(t.amountMinor, t.currency)}`,
                  ),
                  ...(soFar.saleId ? ['the items'] : []),
                  ...(soFar.creditMinor > 0
                    ? [`family credit ${formatMoney(soFar.creditMinor, currency)}`]
                    : []),
                ].join(', ')}
                .
              </p>
            ) : null}
            {/* A refusal changed nothing: the button above sends the cart as it is now. */}
            {failures.map(([key, error]) => (
              <CommandError
                key={key}
                error={error}
                onRetry={error === uncertain ? sendAgain : undefined}
              />
            ))}
            {uncertain && /^(fee|redeem)\|/.test(failures[0]?.[0] ?? '') ? (
              <LockedNote
                error={uncertain}
                reread={async () => {
                  await owedFees.reread();
                  await credits.refetch({ throwOnError: true });
                }}
                onNewRequest={() => {
                  waiting.current = null;
                  commands.reset();
                }}
              />
            ) : uncertain ? (
              <p role="status">
                Only the same request can be sent again. If that does not help, look at{' '}
                <Link to={openSession ? POS_PATHS.session(openSession) : POS_PATHS.base}>
                  the register&apos;s sales
                </Link>{' '}
                before starting a new one.
              </p>
            ) : null}
          </form>
        ) : null}
      </aside>
    </section>
  );
}
