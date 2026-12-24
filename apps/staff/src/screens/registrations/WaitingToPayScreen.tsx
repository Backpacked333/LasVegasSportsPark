/**
 * Waiting to pay (SPK-REG-006, SPK-PAY-012; SPK-UX-005): the families who reserved a place in the
 * app and pay at the front desk, soonest deadline first (`GET /v1/desk-reservations`). The desk
 * types a name or the family's code and opens "Take payment", which prices the family's own
 * basket and records cash, a check or the complex's card terminal; nothing is entered twice.
 * Only names and opaque ids are shown (§4.14).
 */
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useApiPages } from '../../api/useApiPages';
import { deskCode, timeLeft } from '../../features/registration-finance/DeskReservation';
import { TextField } from '../../features/registration-finance/fields';
import { formatInstant, formatMoney } from '../../features/registration-finance/format';
import { REGISTRATION_LINKS, SectionNav } from '../../features/registration-finance/SectionNav';
import { useApp, useNow } from '../../providers/AppProviders';
import { LoadMore } from '../../ui/LoadMore';
import { PageHeader } from '../../ui/Page';
import { QueryBoundary } from '../../ui/QueryBoundary';
import { StatusBadge } from '../../ui/StatusBadge';
import './registrations.css';
import './triage.css';

/** The list is asked once the desk stops typing. */
const TYPING_MS = 250;

export function WaitingToPayScreen() {
  const now = useNow();
  const { facilityId } = useApp();
  const [typed, setTyped] = useState('');
  const [search, setSearch] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setSearch(typed.trim()), TYPING_MS);
    return () => clearTimeout(timer);
  }, [typed]);
  const waiting = useApiPages({
    path: '/desk-reservations',
    request: {
      query: { limit: 50, ...(facilityId ? { facilityId } : {}), ...(search ? { q: search } : {}) },
    },
  });
  return (
    <section aria-labelledby="waiting-title" className="grow">
      <PageHeader
        eyebrow="Registrations · Front desk"
        title="Waiting to pay"
        titleId="waiting-title"
        intro="Families who reserved in the app and pay here. Find them by name or by the code on their phone."
      />
      <SectionNav label="Registrations and waitlists" links={REGISTRATION_LINKS} />
      <form
        role="search"
        aria-label="Find a family"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          setSearch(typed.trim());
        }}
      >
        <TextField
          label="Name or code"
          hint="For example Rivera or K7M-4QP."
          value={typed}
          onChange={setTyped}
        />
      </form>
      <section className="card card-flush wl-card" aria-label="Families waiting to pay">
        <QueryBoundary
          query={waiting}
          label="the families waiting to pay"
          hideAge
          isEmpty={(items) => items.length === 0}
          empty={
            search
              ? {
                  title: 'Nobody found',
                  description:
                    'No reservation waits under this name or code. It may have been paid or released. You can still register the family at the desk.',
                }
              : {
                  title: 'Nobody is waiting to pay',
                  description: 'Places reserved in the app appear here until they are paid.',
                }
          }
        >
          {(items) => (
            <div className="rf-table-wrap">
              <table className="wl-table">
                <thead>
                  <tr>
                    <th scope="col">Code</th>
                    <th scope="col">Family</th>
                    <th scope="col">Registering</th>
                    <th scope="col">Pay by</th>
                    <th scope="col">Price</th>
                    <th scope="col" className="wl-actions-col">
                      Payment
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => {
                    const left = timeLeft(item.payBy, now);
                    const family = item.payer?.displayName || 'Family';
                    return (
                      <tr key={item.id} data-late={left.soon || undefined}>
                        <td>
                          <b>{deskCode(item.code)}</b>
                        </td>
                        <td>{family}</td>
                        <td>
                          {item.participants.map((p) => (
                            <div key={`${p.personId}-${p.offeringId}`}>
                              {p.displayName}: {p.offeringName}
                            </div>
                          ))}
                        </td>
                        <td>
                          <div>{formatInstant(item.payBy, item.facility.timezone)}</div>
                          <span className="caption">
                            {left.text} · {item.facility.name}
                          </span>
                        </td>
                        <td>{formatMoney(item.subtotalMinor, item.currency)}</td>
                        <td className="wl-actions">
                          {item.basketStatus === 'checking_out' ? (
                            <Link to={`/registrations/assisted/${item.basketId}`}>
                              <StatusBadge tone="warning" label="Payment in progress" />
                            </Link>
                          ) : (
                            <Link
                              className="button button-primary button-sm"
                              to={`/registrations/assisted/${item.basketId}`}
                              aria-label={`Take payment from ${family}, code ${deskCode(item.code)}`}
                            >
                              Take payment
                            </Link>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </QueryBoundary>
        <LoadMore pages={waiting} label="families" />
      </section>
      <p className="caption">
        The price is before discounts, credits, taxes and fees; taking the payment shows what is
        due. A place not paid in time is released and the family is told.
      </p>
    </section>
  );
}
