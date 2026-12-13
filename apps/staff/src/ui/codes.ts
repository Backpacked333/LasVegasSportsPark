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
  'exceptions.manage_own_queue': 'Manage exceptions in your queue',
  'core.view_provider_events': 'View the events providers and devices send',
  'finance.read_person_money': 'Read a household’s balance and credits',
  'finance.approve_open_amount_line': 'Approve an open amount',
  'finance.operate_register': 'Sell at a register',
  'finance.export_accounting': 'Prepare accounting exports',
};

/** Exception categories with a staff name (the rest are written out). */
const CATEGORY_LABELS: Readonly<Record<string, string>> = {
  'enrollment.cancellation_consequence_pending': 'Cancellation money to settle',
  'enrollment.transfer_consequence_pending': 'Transfer money to settle',
  'finance.unknown_payment_outcome': 'Payment outcome unknown',
  'finance.unknown_refund_outcome': 'Refund outcome unknown',
  'finance.fulfillment_incomplete': 'Paid, not fulfilled',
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
