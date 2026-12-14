/**
 * SCR-C-34 Payments (SPK-PAY-002, SPK-PAY-004, SPK-PAY-005, SPK-PAY-006, SPK-PAY-007, SPK-REG-003,
 * SPK-AT-004, SPK-UX-004, SPK-UX-008; DEC-008, DEC-073 and POL-016 govern installments and team
 * billing and are the API's configuration, never the app's). Customer words (PA-11): "Amount due",
 * not "obligation"; "Payment", not "payment attempt". Visual system v2 (ADR-008).
 *
 * One screen, five views chosen with the "Show" chips (only the chosen view is read):
 * - What's due (the first view): the balances for the chosen person, whoever is billed for them
 *   (`GET /v1/obligations?debtorPersonId=` for the chosen person, in pages, and for the other
 *   people on the account; a balance billed to someone else says "Billed to you"), opening with
 *   the person's amount
 *   due as a stat tile (`GET /v1/people/{id}/money-summary`, MoneySummary.tsx; protected family
 *   money, "not available" when the account may not see it), then "What's due" (open balances),
 *   then "History", in cursor pages. Each row shows the amount, what is left to pay and the
 *   status; an overpayment is shown, never hidden (SPK-PAY-005); a balance with a payment on its
 *   way says so (`liveAttempt`, SPK-PAY-007). Opening a row shows the order, installments and
 *   "Pay" (ObligationScreen).
 *   "Everyone" opens with the family's total due, the same count as Payments' "Next payment".
 * - Payments, Receipts, Orders: the account's own lists (`GET /v1/me/payments`, `/me/receipts`,
 *   `/me/orders`; MoneyLists.tsx), covering the people this account pays for.
 * - Your share: the team shares asked of this person or of the people they pay for
 *   (`GET /v1/me/contribution-requests`, SCR-C-25; MyContributionsScreen.tsx).
 * Above the views, "Needs attention" lists a payment whose outcome is unknown and a registration
 * checkout in `recovery_required` (§4.11), whichever view is chosen. Pulling the page down reads
 * everything on it again.
 *
 * States: loading; empty (nothing due or paid: the payments illustration); ready; validation
 * failure: on the detail; permission restriction (a person whose balances this account may not
 * see reads "not available", nothing of another payer is shown); stale version: refreshed on
 * return, on focus and on pull; offline (cached with age, paying needs a connection); processing
 * and recovery required: "Payment processing" and "Payment outcome being confirmed. Do not pay
 * again." on the rows and the detail.
 */
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useMemo, useState } from 'react';
import { View } from 'react-native';
import { illustrations } from '../../artwork/manifest';
import type { Schema } from '@sportspark/api-client';
import { useApiPages } from '../../api/useApiPages';
import { useHousehold, type HouseholdPerson } from '../../features/home/household';
import { feeWords } from '../../features/home/todo';
import { totalDue, useFamilyOpenFees } from '../../features/money/due';
import { useApiReads } from '../../features/today/queries';
import { useApiRecords } from '../../features/money/records';
import { liveAttemptStatus, obligationAmounts } from '../../features/money/payment-lists';
import { PeopleGate } from '../../features/money/PeopleGate';
import { useAccountPeople, type AccountPerson } from '../../features/money/people';
import { moneyRoutes } from '../../features/money/routes';
import { obligationStatus, type Obligation } from '../../features/money/status';
import { usePullToRefresh } from '../../features/money/surfaces';
import { useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { ChipRow } from '../../ui/Chip';
import { ListRow } from '../../ui/ListRow';
import { LoadMore } from '../../ui/LoadMore';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { Text } from '../../ui/Text';
import { layout, makeStyles, spacing } from '../../ui/theme';
import { MyContributionsList } from '../teams/MyContributionsScreen';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { MoneySummary } from './MoneySummary';
import { MyOrdersList, MyPaymentsList, MyReceiptsList, NeedsAttention } from './MoneyLists';
import { orderWords } from './receipts-model';
import { feeName } from '../../features/money/format';

export { obligationAmounts };

/**
 * A balance's row title: an order's places and whom they are for ("Winter Break Camp · week 1 +
 * 1 more · Leo"), else the API's description.
 */
export function obligationTitle(
  obligation: Obligation,
  order: Schema<'Order'> | undefined,
  nameOf: (personId: string) => string | null,
): string {
  if (!order || order.lines.length === 0) return feeName(obligation.description);
  const what = orderWords(order);
  const who = what.personId ? nameOf(what.personId) : null;
  return who ? `${what.title} · ${who}` : what.title;
}

/**
 * Whom a balance is for: the person its order's places are for, else the household member its
 * description names ("Spring Rec League · Maya"), else whoever owes it. Only a person this
 * account may look at is followed; anyone else's balance stays with whoever owes it.
 */
export function obligationSubject(
  obligation: Obligation,
  order: Schema<'Order'> | undefined,
  household: readonly Pick<HouseholdPerson, 'id' | 'givenName'>[],
  shown: readonly string[],
): string | null {
  const named =
    order && order.lines.length > 0
      ? orderWords(order).personId
      : feeWords(feeName(obligation.description), household).personId;
  const debtor = obligation.debtor.personId ?? null;
  return named && shown.includes(named) ? named : debtor;
}

function ObligationRows({
  items,
  orders,
  person,
  people,
}: {
  items: readonly Obligation[];
  orders: Readonly<Record<string, Schema<'Order'> | undefined>>;
  person: AccountPerson;
  people: readonly AccountPerson[];
}) {
  const router = useRouter();
  const now = useNow();
  const zone = useKnownFacilityZone().zone;
  const { names } = useHousehold();
  return (
    <View accessibilityRole="list">
      {items.map((obligation) => {
        const live = obligation.liveAttempt ?? null;
        const debtor = obligation.debtor.personId ?? null;
        // A balance shown under the person it is for keeps whoever is billed for it on its row.
        const payer =
          debtor && debtor !== person.personId
            ? people.find((p) => p.personId === debtor)
            : undefined;
        const billed = payer ? `Billed to ${payer.self ? 'you' : payer.displayName}` : null;
        return (
          <ListRow
            key={obligation.id}
            title={obligationTitle(
              obligation,
              obligation.orderId ? orders[obligation.orderId] : undefined,
              (id) => names.get(id) ?? null,
            )}
            detail={[obligationAmounts(obligation), billed].filter(Boolean).join(' · ')}
            // A payment on its way is the status that matters: "do not pay again" (SPK-PAY-007).
            status={live ? liveAttemptStatus(live) : obligationStatus(obligation, now, zone)}
            onPress={() => router.push(moneyRoutes.obligation(obligation.id))}
            accessibilityHint="Opens the amount due, its order, installments and payment"
            testID={`obligation-${obligation.id}`}
          />
        );
      })}
    </View>
  );
}

/**
 * The balances of the person chosen: those they are for, whoever is billed (family walkthrough:
 * choosing a child showed what the child is billed for, not what is due for the child). The
 * person's own balances are read in pages; those of the other people on the account (first page)
 * add the ones for this person. A read the account may not make leaves its balances out.
 */
function ObligationList({ person }: { person: AccountPerson }) {
  const { people } = useAccountPeople();
  const { people: household } = useHousehold();
  const obligations = useApiPages({
    path: '/obligations',
    request: { query: { debtorPersonId: person.personId, limit: 50 } },
  });
  const otherIds = people
    .filter((p) => p.personId !== person.personId)
    .map((p) => p.personId)
    .join(',');
  const otherRequests = useMemo(
    () =>
      (otherIds ? otherIds.split(',') : []).map((id) => ({
        query: { debtorPersonId: id, limit: 50 },
      })),
    [otherIds],
  );
  const others = useApiReads('/obligations', otherRequests).flatMap((r) => r.data?.items ?? []);
  const own = obligations.data ?? [];
  const candidates = [...own, ...others.filter((o) => !own.some((x) => x.id === o.id))];
  // A checkout's balance is described by the API as "Registration order": its order's places say
  // what it was for and whom (family walkthrough issue 10), as the receipt names them; until
  // they are read it is an "Order", as everywhere else (`feeName`).
  const orderReads = useApiRecords(
    '/orders/{id}',
    candidates.flatMap((o) => (o.orderId ? [o.orderId] : [])),
  );
  const orders = Object.fromEntries(
    Object.entries(orderReads).map(([id, r]) => [id, r.data as Schema<'Order'> | undefined]),
  );
  const shown = people.map((p) => p.personId);
  const forPerson = (items: readonly Obligation[]) => {
    const pageIds = new Set(items.map((o) => o.id));
    return [...items, ...others.filter((o) => !pageIds.has(o.id))].filter(
      (o) =>
        obligationSubject(o, o.orderId ? orders[o.orderId] : undefined, household, shown) ===
        person.personId,
    );
  };
  return (
    <>
      <QueryBoundary
        query={obligations}
        label="payments"
        isEmpty={(items) => forPerson(items).length === 0}
        empty={{
          title: 'No payments',
          description: `Anything ${person.self ? 'you owe' : `${person.displayName} owes`} for registrations, and the installments of a plan, will appear here.`,
          source: illustrations['empty-payments'],
          testID: 'payments-empty',
        }}
        unavailableOffline={['paying a balance']}
      >
        {(items) => {
          const mine = forPerson(items);
          const open = mine.filter((o) => o.status === 'open');
          const closed = mine.filter((o) => o.status !== 'open');
          const rows = { orders, person, people };
          return (
            <View>
              {open.length > 0 ? (
                <Section title="What's due" testID="payments-due">
                  <ObligationRows items={open} {...rows} />
                </Section>
              ) : null}
              {closed.length > 0 ? (
                <Section title="History" testID="payments-history">
                  <ObligationRows items={closed} {...rows} />
                </Section>
              ) : null}
            </View>
          );
        }}
      </QueryBoundary>
      <LoadMore pages={obligations} label="balances" />
    </>
  );
}

/**
 * "Everyone": the family's total due on top, counted as Payments' "Next payment" counts it
 * (`money/due`, one source; family walkthrough issue 9).
 */
function EveryoneDue() {
  const styles = useStyles();
  const { open, loading } = useFamilyOpenFees();
  if (loading) return null;
  return (
    <View style={styles.total}>
      <Text variant="headline" testID="payments-everyone-total">
        {totalDue(open) ?? 'Nothing due right now'}
      </Text>
    </View>
  );
}

export type PaymentsView = 'balances' | 'payments' | 'receipts' | 'orders' | 'contributions';

const VIEWS: readonly { value: PaymentsView; label: string }[] = [
  { value: 'balances', label: "What's due" },
  { value: 'payments', label: 'Payments' },
  { value: 'receipts', label: 'Receipts' },
  { value: 'orders', label: 'Orders' },
  { value: 'contributions', label: 'Your share' },
];

export function PaymentsScreen({
  initialView = 'balances',
  startWithEveryone = false,
}: {
  initialView?: PaymentsView;
  /** Open "What's due" on "Everyone" (from Payments › Filter; no person id in the route). */
  startWithEveryone?: boolean;
}) {
  const styles = useStyles();
  const [view, setView] = useState<PaymentsView>(initialView);
  const { refreshing, onRefresh } = usePullToRefresh();
  return (
    <Screen onRefresh={onRefresh} refreshing={refreshing}>
      <RequireSession what="payments">
        <NeedsAttention />
        <ChipRow
          mode="single"
          label="Show"
          options={VIEWS}
          value={view}
          onChange={(next) => next && setView(next)}
          style={styles.views}
          testID="payments-views"
        />
        {view === 'balances' ? (
          <PeopleGate
            pickerLabel="Show payments of"
            everyone
            startWithEveryone={startWithEveryone}
            everyoneHeader={<EveryoneDue />}
          >
            {(person) => (
              <View key={person.personId}>
                <MoneySummary person={person} />
                <ObligationList person={person} />
              </View>
            )}
          </PeopleGate>
        ) : null}
        {view === 'payments' ? <MyPaymentsList /> : null}
        {view === 'receipts' ? <MyReceiptsList /> : null}
        {view === 'orders' ? <MyOrdersList /> : null}
        {view === 'contributions' ? <MyContributionsList /> : null}
      </RequireSession>
    </Screen>
  );
}

const useStyles = makeStyles(() => ({
  views: { marginTop: spacing.sm },
  total: { paddingHorizontal: layout.gutter, paddingTop: spacing.md },
}));

/** Route component for app/payments/index.tsx. */
export function PaymentsRoute() {
  const { show } = useLocalSearchParams<{ show?: string }>();
  return (
    <>
      <Stack.Screen options={{ title: 'Payments' }} />
      <PaymentsScreen startWithEveryone={show === 'everyone'} />
    </>
  );
}
