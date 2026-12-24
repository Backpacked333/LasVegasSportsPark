/**
 * The staff member's own notices (SPK-UX-003, SPK-COMMS-004): the bell in the header says how many
 * are unread (`GET /v1/me/inbox/unread-count`) and opens the inbox beside the page
 * (`GET /v1/me/inbox`, newest first). A notice opens the record it is about, when the viewer's role
 * may read that record, and is marked read with it; "Mark as read" does only that. Offline the
 * notices already loaded stay readable and nothing can be marked.
 */
import type { Schema } from '@sportspark/api-client';
import { useId, useRef, useState } from 'react';
import { useNavigate } from 'react-router';
import { usePermissions } from '../api/permissions';
import { useApiCommand } from '../api/useApiCommand';
import { useApiPages } from '../api/useApiPages';
import { useApiQuery } from '../api/useApiQuery';
import { useApp } from '../providers/AppProviders';
import { Button } from '../ui/Button';
import { CommandError } from '../ui/CommandFeedback';
import { Drawer } from '../ui/Drawer';
import { Icon } from '../ui/Icon';
import { LoadMore } from '../ui/LoadMore';
import { QueryBoundary } from '../ui/QueryBoundary';
import { StatusBadge } from '../ui/StatusBadge';
import { formatDateTime } from '../ui/time';
import { noticeLink } from './notice-links';
import './staff-inbox.css';

type Notice = Schema<'InboxItem'>;

const INBOX_KEY = ['api', '/me/inbox'] as const;
const UNREAD_KEY = ['api', '/me/inbox/unread-count'] as const;
/** The bell is read again as often as the rail's counts. */
const UNREAD_REFRESH_MS = 120_000;
const PAGE = 20;

const isUnread = (notice: Notice) =>
  notice.status === 'delivered' && notice.supersededByNotificationId === null;

function NoticeRow({
  notice,
  timeZone,
  onOpen,
}: {
  notice: Notice;
  timeZone: string | undefined;
  onOpen: (to: string) => void;
}) {
  const { online } = useApp();
  const { isPermitted } = usePermissions();
  const titleId = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const read = useApiCommand('post', '/me/inbox/{id}/read', {
    invalidate: [INBOX_KEY, UNREAD_KEY],
  });
  const unread = isUnread(notice);
  const link = noticeLink(notice.subject, isPermitted);
  const markRead = () =>
    read.submit({
      path: { id: notice.attemptId },
      body: { expectedRevision: notice.revision },
    });
  return (
    <li className="staff-notice" data-unread={unread} aria-labelledby={titleId}>
      <div className="staff-notice-head">
        <h3 id={titleId} ref={title} tabIndex={-1}>
          {notice.title}
        </h3>
        {unread ? <StatusBadge tone="info" label="Unread" /> : null}
        {notice.supersededByNotificationId ? (
          <StatusBadge tone="neutral" label="Replaced by a newer notice" />
        ) : null}
      </div>
      <p className="staff-notice-body">{notice.body}</p>
      <p className="caption">{formatDateTime(notice.deliveredAt ?? notice.createdAt, timeZone)}</p>
      {link || unread ? (
        <div className="actions-row">
          {link ? (
            <Button
              variant="secondary"
              onClick={() => {
                // Opening it is reading it; the screen opens even when that cannot be recorded.
                if (unread && online) void markRead();
                onOpen(link.to);
              }}
            >
              {link.label}
            </Button>
          ) : null}
          {unread ? (
            <Button
              variant="secondary"
              busy={read.isProcessing}
              disabled={!online}
              onClick={() => {
                // The button goes once the notice is read; the keyboard stays on the notice.
                void markRead()
                  .then(() => title.current?.focus())
                  .catch(() => undefined);
              }}
            >
              Mark as read
            </Button>
          ) : null}
        </div>
      ) : null}
      <CommandError error={read.error} onRetry={() => void read.resend()} />
    </li>
  );
}

function InboxDrawer({ timeZone, onClose }: { timeZone?: string; onClose: () => void }) {
  const titleId = useId();
  const navigate = useNavigate();
  const notices = useApiPages({
    path: '/me/inbox',
    request: { query: { limit: PAGE } },
    keyOf: (notice) => notice.attemptId,
  });
  return (
    <Drawer
      open
      onClose={onClose}
      labelledBy={titleId}
      header={<h2 id={titleId}>Your notices</h2>}
      testId="staff-inbox"
    >
      <QueryBoundary
        query={notices}
        label="your notices"
        isEmpty={(items) => items.length === 0}
        empty={{
          title: 'No notices yet',
          description: 'Assignments, schedule changes and published schedules appear here.',
        }}
        unavailableOffline={['marking notices as read']}
      >
        {(items) => (
          <>
            <ul className="staff-notices" aria-label="Notices">
              {items.map((notice) => (
                <NoticeRow
                  key={notice.attemptId}
                  notice={notice}
                  timeZone={timeZone}
                  onOpen={(to) => {
                    onClose();
                    navigate(to);
                  }}
                />
              ))}
            </ul>
            <LoadMore pages={notices} label="notices" />
          </>
        )}
      </QueryBoundary>
    </Drawer>
  );
}

export function StaffInbox({ timeZone }: { timeZone?: string }) {
  const { session } = useApp();
  const [open, setOpen] = useState(false);
  const count = useApiQuery({
    path: '/me/inbox/unread-count',
    enabled: session.status === 'signed_in',
    staleTime: UNREAD_REFRESH_MS,
    refetchInterval: UNREAD_REFRESH_MS,
  });
  const unread = count.data?.unread ?? 0;
  const shown = count.data?.capped ? `${unread}+` : String(unread);
  return (
    <>
      <button
        type="button"
        className="header-button inbox-button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={unread > 0 ? `Your notices, ${shown} unread` : 'Your notices'}
        title="Your notices"
        onClick={() => setOpen(true)}
      >
        <Icon name="notifications" size={18} />
        {unread > 0 ? (
          <span className="inbox-count" aria-hidden="true">
            {shown}
          </span>
        ) : null}
      </button>
      {open ? <InboxDrawer timeZone={timeZone} onClose={() => setOpen(false)} /> : null}
    </>
  );
}
