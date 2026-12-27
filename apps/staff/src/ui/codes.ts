/**
 * Internal codes in staff words (SPK-UX-010: dense but understandable staff views; tour issue 4).
 * Action ids (`finance.operate_register`), exception categories
 * (`enrollment.cancellation_consequence_pending`), queue and role ids (`finance_operator`) and
 * event types are references between modules, not words for the people using the dashboard: a
 * screen shows them through these helpers, never as text. A code with an entry below gets its
 * label; any other one is written out from its last segment ("cancellation consequence pending"),
 * so a code added later is still readable before it gets a label.
 */

/** Action ids whose written-out last segment would not read well on its own. */
const ACTION_LABELS: Readonly<Record<string, string>> = {
  'exceptions.manage': 'Manage exceptions',
  'core.manage_capabilities.enable': 'Turn a capability on',
  'core.manage_capabilities.disable': 'Turn a capability off',
  'exceptions.manage_own_queue': 'Manage exceptions in your queue',
  'core.view_provider_events': 'View the events providers and devices send',
  'enrollment.transfer_enrollment': 'Move a registration',
  'enrollment.manage_placement': 'Place a player on a team',
  'competition.manage_fixtures': 'Change a game',
  'finance.read_person_money': 'Read a household’s balance and credits',
  'finance.approve_open_amount_line': 'Approve an open amount',
  'finance.operate_register': 'Sell at a register',
  'finance.export_accounting': 'Prepare accounting exports',
};

/** Exception categories with a staff name (the rest are written out). */
const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  'communications.recipients_not_reachable': 'People to call',
  'competition.dispute_open': 'Dispute to decide',
  'competition.incident_family_contact': 'Injury: phone the family',
  'competition.replay_to_schedule': 'Replay to add',
  'competition.team_application_waiting': 'Team application to decide',
  'competition.withdrawn_team_games': 'Games of a team that left',
  'enrollment.cancellation_consequence_pending': 'Cancellation money to settle',
  'enrollment.transfer_consequence_pending': 'Transfer money to settle',
  'entry.child_still_on_site': 'Child still here',
  'identity.access_review_opened': 'Access dispute to decide',
  'finance.unknown_payment_outcome': 'Payment outcome unknown',
  'finance.unknown_refund_outcome': 'Refund outcome unknown',
  'finance.payment_disputed': 'Card payment questioned by the bank',
  'finance.dispute_lost': 'Card dispute lost',
  'finance.dispute_evidence_conflict': 'Card dispute to check',
  'finance.fulfillment_incomplete': 'Paid, not fulfilled',
  'identity.privacy_request': 'Privacy request to answer',
  'identity.privacy_erasure_due': 'Deletion to carry out',
  'support.customer_request_waiting': 'Customer waiting for an answer',
  'workforce.uncovered_assignment': 'Shift not covered',
};

/** Queues that are not staff roles. Staff roles read as the role ("Finance operator"). */
const QUEUE_LABELS: Readonly<Record<string, string>> = {
  coach: 'Coach or instructor',
  official: 'Referee or official',
};

function sentence(text: string): string {
  const trimmed = text.trim();
  return trimmed ? `${trimmed[0]!.toUpperCase()}${trimmed.slice(1)}` : trimmed;
}

/** "enrollment.cancellation_consequence_pending" -> "Cancellation consequence pending". */
export function codeLabel(code: string): string {
  const last = code.slice(code.lastIndexOf('.') + 1);
  return sentence(last.replace(/[_-]+/g, ' ')) || code;
}

/** An action id in words: "finance.manage_registers" -> "Manage registers". */
export function actionLabel(action: string): string {
  return ACTION_LABELS[action] ?? codeLabel(action);
}

/**
 * The permission an action needs, to finish a sentence: "permission to manage registers". Used
 * where a screen says what a role does not include, instead of the action id.
 */
export function permissionPhrase(action: string): string {
  const label = actionLabel(action);
  return `permission to ${label[0]!.toLowerCase()}${label.slice(1)}`;
}

/** An operational exception's category in words. */
export function exceptionCategoryLabel(category: string): string {
  return CATEGORY_LABELS[category] ?? codeLabel(category);
}

/** An owner queue (a staff role id) in words: "finance_operator" -> "Finance operator". */
export function queueLabel(queue: string): string {
  return QUEUE_LABELS[queue] ?? codeLabel(queue);
}

/**
 * Who did something, from the actor label the API records ("staff:facilities_operator+coach:
 * 01a26982", "customer:01a26982", "migration.import:<batch>", "kernel.outbox_dispatcher"): the
 * label is a reference for the audit, not words (tour issue 2-6). Staff read as their role ("Coach",
 * "Facilities operator and 2 other roles"), a customer as "A customer", an import as "Data import"
 * and anything the platform did as "The system". The account reference is never shown; a screen
 * that can read the person's name shows that instead (`ActorName`).
 */
export function actorWords(label: string | null | undefined): string {
  const text = (label ?? '').trim();
  if (!text) return 'Not recorded';
  const [kind, roles] = text.split(':');
  if (kind === 'staff') {
    const names = (roles ?? '').split('+').filter(Boolean);
    if (names.length === 0) return 'Staff';
    const first = codeLabel(names[0]!);
    const more = names.length - 1;
    return more === 0 ? first : `${first} and ${more} other ${more === 1 ? 'role' : 'roles'}`;
  }
  if (kind === 'customer') return 'A customer';
  if (text.startsWith('migration.import')) return 'Data import';
  // A display name some records keep ("Front desk", "another authorized adult") stays as written.
  if (/\s/.test(text) || /^[A-Z]/.test(text)) return text;
  return 'The system';
}

/** "1 event", "3 events": a count in words, never "event(s)" (walkthrough issue 7). */
export function eventCount(n: number): string {
  return `${n} ${n === 1 ? 'event' : 'events'}`;
}

/**
 * `actorWords` inside a sentence ("Opened by the system", "approved by a customer"): the words for
 * the platform and a customer start in lower case; a role or a name is kept as written.
 */
export function actorPhrase(label: string | null | undefined): string {
  const words = actorWords(label);
  return words === 'The system' || words === 'A customer' || words === 'Not recorded'
    ? `${words[0]!.toLowerCase()}${words.slice(1)}`
    : words;
}

/**
 * Pending decisions in words (walkthrough wording; SPK-UX-010, PA-11 applied to staff screens): a
 * screen names "the decision on prices, taxes and discounts", never "DEC-007". The topics follow
 * the decision register (docs/package-a/decision-register.md); a decision without a topic here
 * reads as "a decision that has not been made yet". The ids stay on the element for support.
 */
const DECISION_TOPICS: Readonly<Record<string, string>> = {
  'DEC-001': 'the facility inventory and opening hours',
  'DEC-002': 'formats and competition rules',
  'DEC-003': 'youth eligibility, capacity and progression',
  'DEC-007': 'prices, taxes and discounts',
  'DEC-009': 'refunds, credits and transfers',
  'DEC-013': 'providers and production accounts',
  'DEC-014': 'the migration scope',
  'DEC-015': 'support and service targets',
  'DEC-016': 'the optional features the park offers',
  'DEC-018': 'the identity provider',
  'DEC-019': 'the payment processor',
  'DEC-020': 'the messaging providers',
  'DEC-021': 'hosting and recovery',
  'DEC-022': 'the accounting connection',
  'DEC-023': 'hardware interfaces',
  'DEC-045': 'the improvement targets',
  'DEC-048': 'division combinations',
  'DEC-057': 'taxes and fees on sales',
  'DEC-060': 'retention periods',
  'DEC-067': 'sign-offs at cutover',
  'DEC-068': 'the cutover owner',
  'DEC-085': 'how revenue is allocated',
};

/**
 * One decision in words: "the decision on prices, taxes and discounts". `topic` names a decision
 * the register does not describe here (a capability's own record: "rentals").
 */
export function decisionWords(id: string, topic?: string): string {
  const known = DECISION_TOPICS[id] ?? topic;
  return known ? `the decision on ${known}` : 'a decision that has not been made yet';
}

/** Several decisions in words, joined: "the decision on X and the decision on Y". */
export function decisionsWords(ids: readonly string[]): string {
  const words = [...new Set(ids.map((id) => decisionWords(id)))];
  if (words.length === 0) return 'none';
  return words.length === 1
    ? words[0]!
    : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** A requirement, decision, policy or amendment code inside a sentence the API wrote. */
const CODE_IN_TEXT = /\b(?:DEC|POL|PA|MET)-\d+|\bSPK-[A-Z]+(?:-\d+)?|\bSCR-[A-Z]-\d+|§\s?[\d.]+/u;

/**
 * A sentence the API wrote for the documentation ("Memberships with included sessions (§3.16,
 * SPK-COND-001)") without its codes: a bracketed aside that cites one is left out, and any code
 * left is dropped (walkthrough wording, SPK-UX-010).
 */
export function withoutCodes(text: string): string {
  return text
    .replace(/\s*\([^()]*\)/gu, (aside) => (CODE_IN_TEXT.test(aside) ? '' : aside))
    .replace(new RegExp(`\\s*${CODE_IN_TEXT.source}`, 'gu'), '')
    .replace(/\s+([.,;:])/gu, '$1')
    .trim();
}

/**
 * A provider or adapter name in words (walkthrough wording, §5.2): the deterministic test adapters
 * ("fake-payments", "fake-messaging") read as "Payment provider (test)", the local development
 * sign-in ("local-hs256") as "Local sign-in (development)". A selected provider is named as the
 * operator knows it, or as the API records it.
 */
const PROVIDER_LABELS: Readonly<Record<string, string>> = {
  fake: 'Test provider',
  'fake-payments': 'Payment provider (test)',
  'fake-messaging': 'Messaging provider (test)',
  'fake-accounting': 'Accounting provider (test)',
  'fake-access-control': 'Access device provider (test)',
  'fake-assistant': 'Assistant provider (test)',
  'local-hs256': 'Local sign-in (development)',
  stripe: 'Stripe',
};

/** A record made while no real payment provider ran: by a test adapter, or with none selected. */
export function isStandInProvider(name: string): boolean {
  return name === 'none' || /^fake/iu.test(name);
}

export function providerLabel(name: string | null | undefined): string {
  const text = (name ?? '').trim();
  if (!text) return 'Not recorded';
  const known = PROVIDER_LABELS[text];
  if (known) return known;
  const fake = /^fake[-_](.+)$/u.exec(text);
  if (fake) return `${sentence(fake[1]!.replace(/[-_]+/gu, ' '))} provider (test)`;
  // An adapter class: "FakePaymentProvider" -> "Payment provider (test)".
  const adapter = /^Fake([A-Z][A-Za-z]*?)(?:Provider|Adapter)$/u.exec(text);
  if (adapter) {
    const words = adapter[1]!.replace(/(?<=[a-z])(?=[A-Z])/gu, ' ').toLowerCase();
    return `${sentence(words)} provider (test)`;
  }
  return text;
}

/**
 * The part of the system a module is, in words (walkthrough wording: "Checked by: catalog,
 * enrollment" named modules). A module without an entry is written out from its name.
 */
const AREA_LABELS: Readonly<Record<string, string>> = {
  core: 'platform settings',
  identity: 'people and access',
  catalog: 'programs and prices',
  scheduling: 'the schedule',
  competition: 'leagues',
  enrollment: 'registrations',
  finance: 'payments',
  workforce: 'staff scheduling',
  entry: 'check-in',
  facilities: 'facilities',
  communications: 'messages',
  support: 'support',
  migration: 'data import',
  reporting: 'reports',
  automation: 'automation',
};

export function areaLabel(module: string): string {
  return AREA_LABELS[module] ?? codeLabel(module).toLowerCase();
}

/** Several areas in words: "programs and prices and registrations" -> "programs and prices, registrations". */
export function areasWords(modules: readonly string[]): string {
  const words = [...new Set(modules.map(areaLabel))];
  if (words.length <= 1) return words[0] ?? 'none';
  return `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/** A recorded field name in words: "decisionReference" or "decision_reference" -> "Decision reference". */
export function fieldLabel(key: string): string {
  return sentence(
    key
      .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
      .replace(/[_-]+/gu, ' ')
      .toLowerCase(),
  );
}
