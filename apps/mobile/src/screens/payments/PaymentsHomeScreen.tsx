/**
 * Handoff M 4a Payments & receipts (You › Payments & receipts; SPK-PAY-002, SPK-PAY-005,
 * SPK-PAY-007, SPK-PAY-008; ADR-008 visual system v2, **Proposed**):
 *
 * - What's coming next on top, on the night card: the family's earliest open fee (the same reads
 *   as Home's To do), its amount, due date and description, with Pay now (the Pay sheet: never
 *   optimistic, locked while it runs, one idempotency key) and Manage plan. Manage plan opens the
 *   account's instalment plans (`ManagePlanSheet`: change card, pay off early) while the
 *   organization has `pay_time_installments` on (SPK-PAY-018 **Proposed**, PA-16, DEC-117);
 *   otherwise it is absent. No autopay pill is drawn.
 * - Team fees the account holder pays and shares asked of them (`money/team-dues`): one row each,
 *   opening the fee or the share. "All paid" is said only when every read answered and there are
 *   none; a read that failed is said so.
 * - Two tiles: Credits (`GET /v1/people/{id}/money-summary` `creditsAvailable`, opening Credits)
 *   and Paid this year (`paidThisYear` less `refundedThisYear`, saying so); "Tax summary" opens a sheet offering this year's and
 *   last year's payments as a PDF (`features/money/documents`; SPK-PAY-019 **Proposed**, PA-17;
 *   capability `money_documents`); with the capability off the link is absent.
 * - Saved cards (SPK-PAY-017 **Proposed**, PA-16; capability `saved_payment_methods`): a row that
 *   opens the account's saved cards (`/payments/methods`), shown while the capability is on.
 * - History: payments that went through (`GET /v1/me/payments`) and those taken at the front desk
 *   (`GET /v1/me/receipts`, "At the front desk"), each named by what it paid for and who it was
 *   for, with that person's avatar in their colour (`receipts-model.ts`); refunds green with a "+".
 *   A row opens its receipt (M 4b); one from the front desk opens its order or fee. "Filter" opens every money view (what's due,
 *   payments, receipts, orders, your share: `/payments/all`).
 * - States: loading (placeholder rows), empty ("No payments yet"), error with its code and "Try
 *   again", offline (cached with its age; paying needs a connection).
 */
import type { Schema } from '@sportspark/api-client';
import { useRouter, type Href } from 'expo-router';
import { useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import { illustrations } from '../../artwork/manifest';
import { usePermissions } from '../../api/permissions';
import { useApiQuery } from '../../api/useApiQuery';
import { useHousehold } from '../../features/home/household';
import { useTodoReads } from '../../features/home/todo';
import { useMoneyDocuments, YearSummaryDocumentButton } from '../../features/money/documents';
import { dueInAll, openFees } from '../../features/money/due';
import { useTeamDues, type TeamDue } from '../../features/money/team-dues';
import {
  creditsTileWords,
  feeName,
  formatMoney,
  paidThisYearWords,
} from '../../features/money/format';
import { PaySheet } from '../../features/money/PaySheet';
import { useApiRecords } from '../../features/money/records';
import { moneyRoutes } from '../../features/money/routes';
import { dayWord } from '../../features/home/when';
import { formatDay } from '../../features/today/time';
import { useKnownFacilityZone } from '../../features/today/known-zone';
import { useConnectivity, useNow } from '../../providers/AppProviders';
import { RequireSession } from '../../session/RequireSession';
import { Avatar } from '../../ui/Avatar';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { ListRow } from '../../ui/ListRow';
import { personColorOf } from '../../ui/person-colors';
import { QueryBoundary, QueryErrorView } from '../../ui/QueryBoundary';
import { Screen } from '../../ui/Screen';
import { Section } from '../../ui/Section';
import { Sheet } from '../../ui/Sheet';
import { Text } from '../../ui/Text';
import { useToast } from '../../ui/Toast';
import {
  elevation,
  fonts,
  layout,
  makeStyles,
  MIN_TOUCH_SIZE,
  radius,
  spacing,
  tabular,
  type,
  useTheme,
} from '../../ui/theme';
import { ManagePlanSheet } from './ManagePlanSheet';
import { deskReceipts, historyRows, rowAmount, type HistoryRow } from './receipts-model';

type Obligation = Schema<'Obligation'>;

/** Receipt route (M 4b), an opaque id only. */
export const receiptRoute = (paymentId: string) =>
  ({ pathname: '/payments/receipt/[paymentId]', params: { paymentId } }) as Href;

export { dueInAll };

function NextPayment({
  fee,
  who,
  inAll,
  onPay,
  onManage,
}: {
  fee: Obligation;
  /** Whom the fee is for ("Maya"), null when it is the account holder's own. */
  who: string | null;
  inAll: string | null;
  onPay: () => void;
  /** Opens "Manage plan"; null, and no button, while the organization offers no plans (DEC-117). */
  onManage: (() => void) | null;
}) {
  const styles = useStyles();
  const zone = useKnownFacilityZone().zone;
  const offline = useConnectivity().reachable === false;
  const due = formatDay(fee.dueAt, zone).split(', ')[1] ?? formatDay(fee.dueAt, zone);
  return (
    <View style={styles.next} testID="payments-next">
      <Text style={styles.nextLabel}>Next payment</Text>
      <Text style={styles.nextAmount}>
        {formatMoney(fee.totals.remainingMinor, fee.totals.currency)}
      </Text>
      <Text style={styles.nextLine}>
        {[due, feeName(fee.description), who].filter(Boolean).join(' · ')}
      </Text>
      {inAll ? (
        <Text style={styles.nextLine} testID="payments-due-in-all">
          {inAll}
        </Text>
      ) : null}
      <View style={styles.nextButtons}>
        <View style={styles.flex}>
          <Pressable
            onPress={onPay}
            disabled={offline}
            accessibilityRole="button"
            accessibilityLabel="Pay now"
            accessibilityState={{ disabled: offline }}
            style={({ pressed }) => [
              styles.payNow,
              offline ? styles.payNowDisabled : null,
              pressed ? styles.pressed : null,
            ]}
            testID="payments-pay-now"
          >
            <Text style={styles.payNowText}>Pay now</Text>
          </Pressable>
        </View>
        {onManage ? (
          <View style={styles.flex}>
            <Button
              label="Manage plan"
              variant="secondary"
              block
              onPress={onManage}
              testID="payments-manage-plan"
            />
          </View>
        ) : null}
      </View>
      {offline ? <Text style={styles.nextLine}>Paying needs a connection.</Text> : null}
    </View>
  );
}

/** What a row opens: the receipt, or for a desk payment the order (else the fee) it was for. */
function rowRoute(row: HistoryRow): Href | null {
  if (row.paymentId) return receiptRoute(row.paymentId);
  if (row.desk?.orderId) return moneyRoutes.order(row.desk.orderId) as Href;
  if (row.desk?.obligationId) return moneyRoutes.obligation(row.desk.obligationId) as Href;
  return null;
}

function TeamDues({ items }: { items: readonly TeamDue[] }) {
  const router = useRouter();
  const zone = useKnownFacilityZone().zone;
  return (
    <Section title="For your team" testID="payments-team-dues">
      <View accessibilityRole="list">
        {items.map((due) => (
          <ListRow
            key={due.id}
            title={due.title}
            detail={[
              `${formatMoney(due.amountMinor, due.currency)} to pay`,
              due.dueAt ? `due ${formatDay(due.dueAt, zone)}` : null,
            ]
              .filter(Boolean)
              .join(' · ')}
            onPress={() => router.push(due.href)}
            accessibilityHint="Opens what is due and how to pay it"
          />
        ))}
      </View>
    </Section>
  );
}

function HistoryList({ rows }: { rows: HistoryRow[] }) {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const now = useNow();
  const zone = useKnownFacilityZone().zone;
  const { people } = useHousehold();
  if (rows.length === 0) {
    return (
      <EmptyState
        source={illustrations['empty-payments']}
        title="No payments yet"
        message="What you pay for registrations and fees will appear here, with receipts."
      />
    );
  }
  return (
    <View style={styles.history} accessibilityRole="list" testID="payments-history">
      {rows.map((row, index) => {
        const person = people.find((p) => p.id === row.personId);
        const day = dayWord(row.at, now, zone);
        const when = day === 'Today' ? 'Today' : (formatDay(row.at, zone).split(', ')[1] ?? day);
        const refund = row.kind === 'refund';
        const where = row.desk ? `${when} · At the front desk` : when;
        const route = rowRoute(row);
        return (
          <Pressable
            key={row.key}
            onPress={() => route && router.push(route)}
            disabled={!route}
            accessibilityRole="button"
            accessibilityLabel={`${row.title}, ${person ? `${person.givenName}, ` : ''}${when}, ${row.desk ? 'at the front desk, ' : ''}${row.note ? `${row.note}, ` : ''}${refund ? 'refunded ' : ''}${rowAmount(row)}`}
            accessibilityHint={row.desk ? 'Opens what it was for' : 'Opens the receipt'}
            style={({ pressed }) => [
              styles.row,
              index > 0 ? styles.divider : null,
              refund ? { backgroundColor: theme.toneBackgrounds.success } : null,
              pressed ? styles.pressed : null,
            ]}
            testID={`payments-row-${row.key}`}
          >
            {person ? (
              <Avatar
                name={person.givenName}
                id={person.id}
                personColor={personColorOf(theme, person.slot)}
                size={40}
                decorative
              />
            ) : (
              <View style={styles.avatarSpace} />
            )}
            <View style={styles.flex}>
              <Text style={styles.rowTitle}>{row.title}</Text>
              <Text
                variant="footnote"
                style={refund ? { color: theme.colors.success } : styles.muted}
              >
                {refund ? `✓ ${where}` : [where, row.note].filter(Boolean).join(' · ')}
              </Text>
            </View>
            <Text style={[styles.amount, refund ? { color: theme.colors.success } : null]}>
              {rowAmount(row)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function PaymentsHome() {
  const styles = useStyles();
  const theme = useTheme();
  const router = useRouter();
  const { people, selfId } = useHousehold();
  const reads = useTodoReads(people, selfId);
  const payments = useApiQuery({
    path: '/me/payments',
    request: { query: { status: 'succeeded', limit: 20 } },
  });
  const summary = useApiQuery({
    path: '/people/{id}/money-summary',
    request: { path: { id: selfId ?? '' } },
    enabled: !!selfId,
  });
  const desk = useApiQuery({ path: '/me/receipts', request: { query: { limit: 50 } } });
  const items = payments.data?.items ?? [];
  const paidAtDesk = deskReceipts(desk.data?.items ?? []);
  const details = useApiRecords(
    '/payments/{id}',
    items.map((p) => p.id),
    payments.data !== undefined,
  );
  const orders = useApiRecords(
    '/orders/{id}',
    [...items, ...paidAtDesk].flatMap((p) => (p.orderId ? [p.orderId] : [])),
    payments.data !== undefined,
  );
  const obligations = useApiRecords(
    '/obligations/{id}',
    [...items, ...paidAtDesk].flatMap((p) =>
      p.obligationId && !p.orderId ? [p.obligationId] : [],
    ),
    payments.data !== undefined,
  );
  // A row is named by what it paid for; until those reads answered (or failed) the history waits,
  // so it never reads "Payment · Today" first and the names a moment later (family walkthrough
  // issue 35).
  const naming =
    desk.isLoading ||
    [details, orders, obligations].some((records) => Object.values(records).some((r) => r.loading));
  const dataOf = <T,>(records: Record<string, { data?: T }>) =>
    Object.fromEntries(Object.entries(records).map(([id, r]) => [id, r.data]));
  const rows = historyRows(
    items,
    dataOf(details as never),
    dataOf(orders as never),
    dataOf(obligations as never),
    paidAtDesk,
  );
  // Counted as the "Everyone" total of All payments counts it (`money/due`).
  const open = openFees(reads.obligations);
  const next = open[0];
  const team = useTeamDues(selfId);
  const dueError = reads.dueError ?? team.error;
  const nextFor = next?.debtor.personId
    ? (people.find((p) => p.id === next.debtor.personId && !p.self)?.givenName ?? null)
    : null;
  const permissions = usePermissions();
  const savedCardsOn = permissions.isCapabilityEnabled('saved_payment_methods') === true;
  const documentsOn = useMoneyDocuments();
  const toast = useToast();
  const plansOn = permissions.isCapabilityEnabled('pay_time_installments') === true;
  const [managing, setManaging] = useState(false);
  const [paying, setPaying] = useState<Obligation | null>(null);
  const [tax, setTax] = useState(false);
  const payRef = useRef<View>(null);
  // Never "$0.00" before the summary answered (tour issue 4-2).
  const creditWords = creditsTileWords(summary, formatMoney, '$0.00');
  const paid = paidThisYearWords(summary.data);
  // The year "Paid this year" counts from, on the clock the API counted it on.
  const summaryYear = summary.data
    ? Number(
        new Intl.DateTimeFormat('en-US', {
          year: 'numeric',
          timeZone: summary.data.yearTimeZone,
        }).format(new Date(summary.data.asOf)),
      )
    : null;

  return (
    <View testID="payments-home">
      {next ? (
        <View ref={payRef} collapsable={false}>
          <NextPayment
            fee={next}
            who={nextFor}
            inAll={dueInAll(open)}
            onPay={() => setPaying(next)}
            onManage={plansOn ? () => setManaging(true) : null}
          />
        </View>
      ) : reads.loading || team.loading || team.items.length > 0 ? null : dueError ? (
        <QueryErrorView
          error={dueError}
          onRetry={() => {
            reads.refetch();
            team.refetch();
          }}
        />
      ) : (
        <View style={[elevation(theme, 'card'), styles.allPaid]} testID="payments-all-paid">
          <Text style={styles.rowTitle}>✓ All paid</Text>
          <Text variant="footnote" tone="muted">
            Nothing is due right now.
          </Text>
        </View>
      )}
      {team.items.length > 0 ? <TeamDues items={team.items} /> : null}
      <View style={styles.tiles}>
        <Pressable
          onPress={() => router.push('/credits')}
          accessibilityRole="button"
          accessibilityLabel={`Credits, ${creditWords.spoken}, used first at checkout`}
          style={[elevation(theme, 'card'), styles.tile]}
          testID="payments-credits"
        >
          <Text style={styles.tileLabel}>Credits</Text>
          <Text style={styles.tileValue}>{creditWords.value}</Text>
          <Text variant="footnote" tone="muted">
            Used first at checkout
          </Text>
        </Pressable>
        <View style={[elevation(theme, 'card'), styles.tile]} testID="payments-paid-year">
          <Text style={styles.tileLabel}>Paid this year</Text>
          <Text style={styles.tileValue}>{paid.value}</Text>
          {paid.note ? (
            <Text variant="footnote" tone="muted">
              {paid.note}
            </Text>
          ) : null}
          {documentsOn ? (
            <Pressable
              onPress={() => setTax(true)}
              accessibilityRole="button"
              accessibilityLabel="Tax summary"
              hitSlop={8}
              testID="payments-tax"
            >
              <Text style={styles.tileLink}>Tax summary ↓</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
      {savedCardsOn ? (
        <View style={styles.links}>
          <ListRow
            title="Saved cards"
            subtitle="The cards you pay with"
            icon="credit_card"
            onPress={() => router.push('/payments/methods' as Href)}
            testID="payments-saved-cards"
          />
          {plansOn && !next ? (
            <ListRow
              title="Payment plans"
              subtitle="Change the card or pay early"
              icon="event_repeat"
              onPress={() => setManaging(true)}
              testID="payments-plans"
            />
          ) : null}
        </View>
      ) : null}
      <View style={styles.historyHead}>
        <Text style={styles.heading} accessibilityRole="header">
          History
        </Text>
        <Pressable
          onPress={() => router.push('/payments/all?show=everyone' as Href)}
          accessibilityRole="button"
          accessibilityLabel="Filter: every payment, receipt and order"
          style={styles.filter}
        >
          <Text style={styles.tileLink}>Filter</Text>
        </Pressable>
      </View>
      <QueryBoundary
        query={payments}
        label="your payments"
        empty={{ title: 'No payments yet', description: '' }}
      >
        {() =>
          naming ? (
            <Text
              variant="footnote"
              tone="muted"
              style={styles.loadingNames}
              testID="payments-history-loading"
            >
              Loading your payments…
            </Text>
          ) : (
            <>
              {/* Never "No payments yet" when the payments made at the desk could not be read. */}
              {rows.length > 0 || !desk.error ? <HistoryList rows={rows} /> : null}
              {desk.error && !desk.data ? (
                <QueryErrorView error={desk.error} onRetry={() => void desk.refetch()} />
              ) : null}
            </>
          )
        }
      </QueryBoundary>

      <PaySheet
        open={paying !== null}
        onClose={() => setPaying(null)}
        obligation={paying}
        subtitle={paying ? paying.description : ''}
        onPaid={(outcome) => {
          // The fee is paid (or replaced by its plan): the sheet has nothing left to pay.
          setPaying(null);
          const amount = formatMoney(outcome.payment.amountMinor, outcome.payment.currency);
          toast.show({ message: `Paid ${amount.replace(/\.00$/u, '')}. Your receipt is below.` });
          reads.refetch();
          void payments.refetch();
          void summary.refetch();
        }}
        returnFocusTo={payRef}
      />
      <ManagePlanSheet
        open={managing}
        onClose={() => {
          setManaging(false);
          reads.refetch();
        }}
      />
      <Sheet open={tax} onClose={() => setTax(false)} title="Tax summary">
        {documentsOn && selfId && summaryYear !== null ? (
          <View style={styles.sheet} testID="payments-tax-sheet">
            <Text variant="body">
              Every payment you made in a calendar year and every refund, with the totals, as a PDF.
              It is a record of payments, not tax advice.
            </Text>
            <YearSummaryDocumentButton personId={selfId} year={summaryYear} variant="primary" />
            <YearSummaryDocumentButton personId={selfId} year={summaryYear - 1} />
            <Text variant="footnote" tone="muted">
              {`${summaryYear} is the year so far. A payment you made for a child is on your summary.`}
            </Text>
          </View>
        ) : null}
      </Sheet>
    </View>
  );
}

export function PaymentsHomeScreen() {
  return (
    <Screen>
      <RequireSession what="your payments">
        <PaymentsHome />
      </RequireSession>
    </Screen>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  flex: { flex: 1, gap: 2 },
  loadingNames: { paddingHorizontal: layout.gutter },
  next: {
    marginHorizontal: layout.gutter,
    marginTop: spacing.sm,
    padding: spacing.lg,
    gap: spacing.xs,
    borderRadius: radius.xl,
    backgroundColor: colors.night,
  },
  nextLabel: { ...fonts.semibold, fontSize: 13, lineHeight: 18, color: colors.floodlight },
  nextAmount: { ...tabular(type.largeTitle), ...fonts.bold, color: colors.onNight },
  nextLine: { ...type.callout, color: colors.onNightBody },
  nextButtons: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md },
  // Floodlight on night: the design's primary action on the next-payment card.
  payNow: {
    height: 48,
    borderRadius: radius.pill,
    backgroundColor: colors.floodlight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  payNowDisabled: { backgroundColor: colors.nightLine },
  payNowText: { ...fonts.bold, fontSize: 16, color: colors.onFloodlight },
  allPaid: {
    marginHorizontal: layout.gutter,
    marginTop: spacing.sm,
    padding: spacing.lg,
    gap: spacing.xs,
    borderRadius: radius.lg,
  },
  tiles: {
    flexDirection: 'row',
    gap: spacing.md,
    marginHorizontal: layout.gutter,
    marginTop: spacing.md,
  },
  tile: { flex: 1, padding: 14, gap: 2, borderRadius: radius.lg },
  tileLabel: { ...fonts.semibold, fontSize: 13, lineHeight: 18, color: colors.textMuted },
  tileValue: { ...tabular({}), ...fonts.bold, fontSize: 22, lineHeight: 28, color: colors.text },
  tileLink: { ...fonts.semibold, fontSize: 14, lineHeight: 20, color: colors.primary },
  links: { marginHorizontal: layout.gutter, marginTop: spacing.md },
  historyHead: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: layout.gutter,
    marginTop: spacing.xl,
  },
  heading: { ...type.title3, ...fonts.semibold, color: colors.text },
  filter: { minHeight: MIN_TOUCH_SIZE, justifyContent: 'center' },
  history: {
    marginHorizontal: layout.gutter,
    marginTop: spacing.sm,
    borderRadius: radius.lg,
    borderWidth: 1,
    borderColor: colors.border,
    backgroundColor: colors.background,
    overflow: 'hidden',
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.md,
    minHeight: 64,
    paddingVertical: spacing.md,
    paddingHorizontal: 14,
  },
  divider: { borderTopWidth: 1, borderTopColor: colors.divider },
  pressed: { opacity: 0.75 },
  avatarSpace: { width: 40 },
  rowTitle: { ...fonts.bold, fontSize: 16, lineHeight: 21, color: colors.text },
  muted: { color: colors.textMuted },
  amount: { ...tabular({}), ...fonts.bold, fontSize: 16, color: colors.text },
  sheet: { gap: spacing.md },
}));
