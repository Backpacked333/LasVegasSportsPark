/**
 * Open decisions (`/admin/decisions`; §6.6, §6.7, SPK-UX-010): the one place in the staff site that
 * says what the park has not decided, who decides it and what the system does until then. Other
 * screens say what staff can do today and never repeat this list. The entries are kept in
 * `features/insight-admin/open-decisions.ts`, which follows the decision register.
 *
 * The page changes nothing and shows no customer data. It is offered to the roles that read the
 * capability switches (system administrator, general manager), like the other settings pages.
 */
import { Link } from 'react-router';
import { usePermissions } from '../../api/permissions';
import { AdminNav } from '../../features/insight-admin/nav';
import { OPEN_DECISIONS, type OpenDecision } from '../../features/insight-admin/open-decisions';
import { useMayOpen } from '../../navigation/screen-reads';
import { PageHeader } from '../../ui/Page';
import { StateView } from '../../ui/StateView';

export const OPEN_DECISIONS_ACTION = 'core.view_capabilities';

function DecisionRow({ item }: { item: OpenDecision }) {
  const mayOpen = useMayOpen();
  return (
    <li data-decisions={item.decisions.join(' ')}>
      <div className="row-text">
        <span className="row-title">{item.question}</span>
        <span>Until then: {item.untilThen}</span>
        <span className="caption">
          Decided by: {item.owner}
          {item.screen && mayOpen(item.screen.path) ? (
            <>
              {' · '}
              <Link to={item.screen.path}>Open {item.screen.label}</Link>
            </>
          ) : null}
        </span>
      </div>
    </li>
  );
}

export function OpenDecisionsScreen() {
  const permitted = usePermissions().isPermitted(OPEN_DECISIONS_ACTION);
  return (
    <section aria-labelledby="open-decisions-title" className="ia-screen">
      <PageHeader
        eyebrow="Business · Administration"
        title="Open decisions"
        titleId="open-decisions-title"
        intro="What the park still has to decide, who decides it, and what the system does until then."
      />
      <AdminNav />
      {permitted === undefined ? (
        <StateView variant="loading" label="your permissions" />
      ) : permitted ? (
        OPEN_DECISIONS.map((group) => (
          <section key={group.id} className="ia-section" aria-labelledby={`decisions-${group.id}`}>
            <h3 id={`decisions-${group.id}`}>{group.title}</h3>
            <ul className="list" aria-labelledby={`decisions-${group.id}`}>
              {group.items.map((item) => (
                <DecisionRow key={item.question} item={item} />
              ))}
            </ul>
          </section>
        ))
      ) : (
        <StateView
          variant="unavailable"
          description="This page is for the system administrator and the general manager."
        />
      )}
    </section>
  );
}
