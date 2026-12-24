/**
 * Rows of SCR-C-03 Home's "To do" card that open an item elsewhere (SPK-UX-003 "actions required
 * before participation", then "invitations and offers"; PA-11 SPK-UX-011 **Proposed**; ADR-008),
 * under the redesign's in-place rows (handoff 1b). Registrations waiting on the customer come
 * first (they are not in the inbox), then action notices, then invitations and offers. Each row
 * carries one verb ("Pay", "Sign form", "Answer", "Accept") and opens the item: a registration its
 * record, a notice the record it is about (`noticeTarget`, with the inbox "read" request) or else
 * the notice in the inbox. The same rows show the pinned recovery and "In progress".
 */
import type { Schema } from '@sportspark/api-client';
import { Pressable, View } from 'react-native';
import { changeSummary } from '../../features/today/ChangeDetails';
import { scheduleChangeOf } from '../../features/today/notices';
import { nameOf } from '../../features/today/queries';
import { enrollmentStatus, noticeStatus } from '../../features/today/status';
import { Icon } from '../../ui/Icon';
import { ListRow } from '../../ui/ListRow';
import { STATUS_GLYPHS, type StatusTone } from '../../ui/StatusBadge';
import { Text } from '../../ui/Text';
import { fonts, layout, makeStyles, MIN_TOUCH_SIZE, spacing, useTheme } from '../../ui/theme';
import { noticeVerb } from './home-layout';
import { noticeFor, openNoticeHint, useOpenNotice } from './open-notice';
import type { PendingRegistration } from './pending-registrations';
import { TodoLinkRow } from './TodoList';

type InboxItem = Schema<'InboxItem'>;

/** The name of a registration's activity: with the enrollment (ENR-02), else the offering read. */
export function registrationName(
  row: PendingRegistration,
  offeringNames: Map<string, string>,
): string {
  const { enrollment } = row;
  return enrollment.offering?.name ?? offeringNames.get(enrollment.offeringId) ?? 'Registration';
}

/**
 * A registration as a row (To do with its verb; the pinned recovery and "In progress" without).
 * Its status keeps its badge: "Payment processing", "awaiting placement" and "confirmed" must
 * never look alike (SPK-UX-004).
 */
export function RegistrationRow({
  row,
  names,
  offeringNames,
  verb,
  onPress,
  testID,
}: {
  row: PendingRegistration;
  names: Map<string, string>;
  offeringNames: Map<string, string>;
  verb?: string;
  onPress?: () => void;
  testID: string;
}) {
  const { enrollment, operation, checkout } = row;
  const offeringName = registrationName(row, offeringNames);
  return (
    <ListRow
      title={offeringName}
      detail={`For: ${nameOf(names, enrollment.participantPersonId)}`}
      value={verb}
      status={enrollmentStatus(enrollment, { offeringName, operation, checkout })}
      onPress={onPress}
      accessibilityHint={onPress ? 'Opens the registration' : undefined}
      testID={`${testID}-${enrollment.id}`}
    />
  );
}

const NOTICE_TILES: Readonly<Record<string, { icon: string; tone: StatusTone }>> = {
  payment_attention: { icon: 'payments', tone: 'warning' },
  availability_request: { icon: 'event_available', tone: 'info' },
  team_invitation: { icon: 'group_add', tone: 'info' },
  waitlist_offer: { icon: 'hourglass_top', tone: 'pending' },
  placement: { icon: 'groups', tone: 'info' },
};
const NOTICE_TILE = { icon: 'notifications', tone: 'info' } as const;

/** The spoken name of a notice row: title, whom it is for with its words, verb, read or unread. */
function noticeLabel(item: InboxItem, names: Map<string, string>): string {
  return [
    item.title,
    `${noticeFor(item, names)}${item.body}`,
    noticeVerb(item),
    noticeStatus(item).label,
  ].join(', ');
}

/** "Maya · A place in Goalkeeper Basics is held until…": whom a notice is for, then its words. */
function noticeLine(item: InboxItem, names: Map<string, string>): string {
  const who = (item.subjectPersonIds ?? []).map((id) => nameOf(names, id)).join(', ');
  return [who, item.body].filter(Boolean).join(' · ');
}

/** A notice as a To do row with its verb (handoff M 1b); it opens the item it is about. */
export function NoticeRow({
  item,
  names,
  first,
}: {
  item: InboxItem;
  names: Map<string, string>;
  first: boolean;
}) {
  const openNotice = useOpenNotice();
  const tile = NOTICE_TILES[item.kind] ?? NOTICE_TILE;
  return (
    <TodoLinkRow
      icon={tile.icon}
      tone={tile.tone}
      title={item.title}
      line={noticeLine(item, names)}
      verb={noticeVerb(item)}
      label={noticeLabel(item, names)}
      hint={openNoticeHint(item)}
      onPress={() => openNotice(item)}
      first={first}
      testID={`home-notice-${item.attemptId}`}
    />
  );
}

/**
 * An injury report, or an urgent schedule change about something other than the next activity (SPK-UX-003 keeps it
 * first on Home): one line that opens it, never a card above the hero (handoff M 1b starts with
 * the hero; the old and new details are in the Inbox under Changes, INTERACTIONS 2d). A change
 * to the next activity itself is on the hero card instead.
 */
export function UrgentLine({ item, names }: { item: InboxItem; names: Map<string, string> }) {
  const openNotice = useOpenNotice();
  const styles = useStyles();
  const { colors } = useTheme();
  const change = scheduleChangeOf(item);
  const now = change ? changeSummary(change).now : null;
  // An injury report has no old and new details: whom it is about and what it says.
  const line = now ? `Now: ${now}` : item.kind === 'injury_report' ? noticeLine(item, names) : null;
  return (
    <Pressable
      onPress={() => openNotice(item)}
      accessibilityRole="button"
      accessibilityLabel={noticeLabel(item, names)}
      accessibilityHint={openNoticeHint(item)}
      style={({ pressed }) => [styles.urgent, pressed ? styles.pressed : null]}
      testID={`home-notice-${item.attemptId}`}
    >
      <Text style={styles.urgentGlyph}>
        {STATUS_GLYPHS[change?.kind === 'canceled' ? 'danger' : 'warning']}
      </Text>
      <View style={styles.urgentWords}>
        <Text variant="callout" style={styles.urgentTitle} numberOfLines={1}>
          {item.title}
        </Text>
        {line ? (
          <Text variant="footnote" tone="muted" numberOfLines={now ? 1 : 3}>
            {line}
          </Text>
        ) : null}
      </View>
      <Icon name="chevron_right" size={22} color={colors.primary} />
    </Pressable>
  );
}

const useStyles = makeStyles(({ colors }) => ({
  urgent: {
    minHeight: MIN_TOUCH_SIZE,
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.sm,
    paddingHorizontal: layout.gutter,
    paddingVertical: spacing.xs,
  },
  pressed: { opacity: 0.7 },
  urgentGlyph: { ...fonts.bold, fontSize: 15, lineHeight: 21, color: colors.warning },
  urgentWords: { flex: 1 },
  urgentTitle: { ...fonts.semibold, color: colors.text },
}));
