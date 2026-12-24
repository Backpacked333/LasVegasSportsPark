/**
 * Requests to delete an account or copy a person's data (§4.13, §4.14, SPK-UX-006), the list:
 * `GET /v1/privacy-requests`, the open ones first by the day they have to be answered, or the
 * finished ones. For the roles that handle them (`identity.handle_privacy_request`); the front desk
 * writes a request down from a person's record (`RecordPrivacyRequest`). Each opens its own page.
 */
import { useState } from 'react';
import { Link } from 'react-router';
import { useMayList } from '../../api/permissions';
import { useApiPages } from '../../api/useApiPages';
import { PeopleNav } from '../../features/people/PeopleNav';
import {
  askedBy,
  HANDLE_PRIVACY_ACTION,
  isOpenRequest,
  PRIVACY_STATUS,
  privacyRequestTitle,
  type PrivacyRequestSummary,
} from '../../features/people/privacy';
import { useNow } from '../../providers/AppProviders';
import { SelectField } from '../../ui/FormFields';
import { LoadMore } from '../../ui/LoadMore';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StateView } from '../../ui/StateView';
import { StatusBadge } from '../../ui/StatusBadge';
import { formatDateTime } from '../../ui/time';
import '../../features/grow/grow.css';

export const PRIVACY_PAGE_SIZE = 25;

function RequestRow({ request, now }: { request: PrivacyRequestSummary; now: Date }) {
  const late = isOpenRequest(request) && new Date(request.dueAt).getTime() < now.getTime();
  return (
    <li>
      <div className="row-text">
        <Link to={`/people/privacy-requests/${request.id}`} className="row-title">
          {`${privacyRequestTitle(request)}: ${askedBy(request)}`}
        </Link>
        <span className="caption">
          {`asked ${formatDateTime(request.requestedAt)}${
            request.source === 'staff' ? ' (written down by staff)' : ' in the app'
          } · ${
            request.closedAt
              ? `finished ${formatDateTime(request.closedAt)}`
              : `answer by ${formatDateTime(request.dueAt)}`
          }`}
        </span>
      </div>
      <span className="actions-row">
        <StatusBadge {...PRIVACY_STATUS[request.status]} />
        {late ? <StatusBadge tone="danger" label="Late" /> : null}
      </span>
    </li>
  );
}

function Requests({ state }: { state: 'open' | 'closed' }) {
  const now = useNow();
  const pages = useApiPages({
    path: '/privacy-requests',
    request: { query: { limit: PRIVACY_PAGE_SIZE, state } },
  });
  return (
    <>
      <QueryBoundary
        query={pages}
        label="requests"
        isEmpty={(items) => items.length === 0}
        empty={{
          title: state === 'open' ? 'Nothing to answer' : 'None finished',
          description:
            state === 'open'
              ? 'Nobody is waiting for a deletion or a copy of their data.'
              : 'No request has been finished yet.',
        }}
      >
        {(items) => (
          <ul className="list" aria-label="Privacy requests">
            {items.map((request) => (
              <RequestRow key={request.id} request={request} now={now} />
            ))}
          </ul>
        )}
      </QueryBoundary>
      <LoadMore pages={pages} label="requests" />
    </>
  );
}

export function PrivacyRequestsScreen() {
  const mayList = useMayList(HANDLE_PRIVACY_ACTION);
  const [state, setState] = useState<'open' | 'closed'>('open');
  return (
    <section aria-labelledby="privacy-title" className="grow">
      <span className="eyebrow">Grow · People and families</span>
      <h2 id="privacy-title">Privacy requests</h2>
      <PeopleNav />
      <p className="caption">
        People who asked for their account to be deleted or for a copy of their data. Nothing is
        deleted by itself.
      </p>
      <section className="panel" aria-label="Requests">
        {mayList === undefined ? (
          <StateView variant="loading" label="your permissions" />
        ) : !mayList ? (
          <StateView
            variant="unavailable"
            title="Not available to you"
            description="A general manager or system administrator handles these. You can write a request down on the person's record."
          />
        ) : (
          <>
            <SelectField
              label="Show"
              options={[
                { value: 'open', label: 'To answer' },
                { value: 'closed', label: 'Finished' },
              ]}
              value={state}
              onChange={(value) => setState(value === 'closed' ? 'closed' : 'open')}
            />
            <Requests key={state} state={state} />
          </>
        )}
      </section>
    </section>
  );
}
