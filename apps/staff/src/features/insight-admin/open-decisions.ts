/**
 * What the park still has to decide (§6.6; docs/package-a/decision-register.md), kept on one page
 * for the administrator (`/admin/decisions`) instead of a banner on every screen that touches it.
 * Every other screen says what staff can do today; this list says what is open, who decides it and
 * what the system does until then.
 *
 * `untilThen` describes behaviour that exists, never the answer that is expected. The decision ids
 * go on the element for support; `__tests__/open-decisions.test.ts` checks that each one is a
 * record of the register, so an entry cannot outlive a renamed or removed record unnoticed. An
 * entry goes when the register records its decision as approved.
 */
export interface OpenDecision {
  readonly question: string;
  readonly owner: string;
  readonly untilThen: string;
  readonly decisions: readonly string[];
  /** The screen where today's answer is entered or shown. */
  readonly screen?: { readonly path: string; readonly label: string };
}

export interface OpenDecisionGroup {
  readonly id: string;
  readonly title: string;
  readonly items: readonly OpenDecision[];
}

export const OPEN_DECISIONS: readonly OpenDecisionGroup[] = [
  {
    id: 'programs',
    title: 'Programs and registration',
    items: [
      {
        question: 'Age bands, group sizes and coach numbers for youth programs',
        owner: 'Program manager',
        untilThen: 'The ages, places and staffing entered on each program apply.',
        decisions: ['DEC-003'],
        screen: { path: '/programs', label: 'Programs' },
      },
      {
        question: 'How long an offer or a hold lasts, and which sign-ups a person must approve',
        owner: 'Product and operations',
        untilThen:
          'The system’s own times apply, and each offer shows when it ends. Joining a team or entering one waits for approval; an approval does not keep a place free.',
        decisions: ['DEC-006', 'DEC-028', 'DEC-029'],
        screen: { path: '/registrations/waitlists', label: 'Waitlists' },
      },
      {
        question: 'Whether a family may check out with only part of its basket',
        owner: 'Product and operations',
        untilThen: 'The whole basket is booked, or none of it.',
        decisions: ['DEC-026'],
      },
      {
        question: 'Who may let someone in who does not meet the age or other rules',
        owner: 'Product and operations; League manager; Program manager',
        untilThen:
          'The program manager, league manager, general manager and system administrator may, with a written reason.',
        decisions: ['DEC-066'],
        screen: { path: '/registrations', label: 'Registrations' },
      },
      {
        question: 'Which skills coaches assess, and what parents see of it',
        owner: 'Program manager; Operator/privacy owner',
        untilThen:
          'The program manager writes and approves the templates. A parent sees an assessment only after the program manager approves it.',
        decisions: ['DEC-054', 'DEC-055'],
      },
    ],
  },
  {
    id: 'leagues',
    title: 'Leagues and games',
    items: [
      {
        question:
          'The playing rules for each format: players, match length, cards, forfeits and ties',
        owner: 'League manager',
        untilThen: 'Each season plays by the rule set entered for it.',
        decisions: ['DEC-002'],
        screen: { path: '/leagues/rule-sets', label: 'Rule sets' },
      },
      {
        question: 'Which divisions you offer, and which wishes of teams the schedule must respect',
        owner: 'League manager; Program manager for youth',
        untilThen: 'Staff build the divisions and the preferences of each season.',
        decisions: ['DEC-048', 'DEC-049'],
        screen: { path: '/leagues', label: 'Leagues' },
      },
      {
        question: 'Who makes a result official',
        owner: 'League manager',
        untilThen: 'The league manager does, with any other role the season’s rule set names.',
        decisions: ['DEC-065'],
        screen: { path: '/leagues/results-review', label: 'Results to check' },
      },
      {
        question: 'How long a suspension lasts, which games it covers and how an appeal works',
        owner: 'League manager; Operations',
        untilThen: 'The league manager decides each case and writes the reason.',
        decisions: ['DEC-010', 'DEC-063'],
        screen: { path: '/leagues/discipline', label: 'Discipline' },
      },
      {
        question: 'How players without a team are placed, and what you ask them',
        owner: 'Product and operations; Operator/privacy owner',
        untilThen: 'Staff place each player. Their details are never shown to the public.',
        decisions: ['DEC-031', 'DEC-051'],
      },
    ],
  },
  {
    id: 'money',
    title: 'Money',
    items: [
      {
        question:
          'Prices, taxes, discounts and rounding, with member prices, price steps, extras and uniforms',
        owner: 'Finance; Product owner',
        untilThen:
          'Customers are charged the prices entered on each program. A tax, fee or discount applies only once finance has approved it.',
        decisions: ['DEC-007', 'DEC-057', 'DEC-096', 'DEC-097', 'DEC-098', 'DEC-101'],
        screen: { path: '/programs', label: 'Programs' },
      },
      {
        question: 'How a team pays: one payer, each player, or in installments',
        owner: 'Finance and league manager; Product owner',
        untilThen: 'Each season uses the way of paying chosen for it.',
        decisions: ['DEC-008', 'DEC-073'],
        screen: { path: '/finance/obligations', label: 'Money owed' },
      },
      {
        question: 'When money goes back, how long a credit lasts and how cash is handled',
        owner: 'Finance',
        untilThen:
          'The refund terms approved for each program apply. A credit ends on the date finance enters, or never.',
        decisions: ['DEC-009', 'DEC-058'],
        screen: { path: '/finance/credits', label: 'Credits' },
      },
      {
        question: 'What officials must prove, what they are paid and who approves it',
        owner: 'Operations and finance',
        untilThen:
          'Fees are entered for each game and approved by finance or the general manager. Nobody is paid from here.',
        decisions: ['DEC-011', 'DEC-052'],
        screen: { path: '/staff/fees', label: 'Hours and fees' },
      },
      {
        question: 'How income is shared out over field hours, and which targets to compare it with',
        owner: 'Finance; Sponsor',
        untilThen: 'A figure per field hour shows only after you choose a method in the report.',
        decisions: ['DEC-085', 'DEC-045'],
        screen: { path: '/reports/insight', label: 'Utilization and economics' },
      },
    ],
  },
  {
    id: 'day',
    title: 'Fields, arrivals and pickup',
    items: [
      {
        question: 'Your fields and spaces, their sizes, opening hours and closures',
        owner: 'Operations',
        untilThen: 'Only what is entered under resources can be booked.',
        decisions: ['DEC-001'],
        screen: { path: '/schedule/resources', label: 'Resources' },
      },
      {
        question: 'Which clashes and rest times the schedule must check',
        owner: 'Operations; Program manager',
        untilThen:
          'The same space, team or person cannot be booked twice at one time. The schedule refuses it.',
        decisions: ['DEC-050'],
        screen: { path: '/schedule', label: 'Schedule' },
      },
      {
        question: 'What staff do at pickup when the connection is down',
        owner: 'Operations',
        untilThen:
          'No child is released without the live check. Staff keep the child and call the manager on duty.',
        decisions: ['DEC-005', 'DEC-034'],
      },
      {
        question: 'How old a saved arrival list may be when the desk works without a connection',
        owner: 'Operations; Technical lead/operator',
        untilThen:
          'Arrivals and attendance are saved on the device and sent when it reconnects. What was recorded from an old list is marked for review.',
        decisions: ['DEC-032', 'DEC-033'],
        screen: { path: '/arrival', label: 'Arrival desk' },
      },
    ],
  },
  {
    id: 'people',
    title: 'People, privacy and messages',
    items: [
      {
        question: 'How a parent proves a child is theirs, and what changes when the child turns 18',
        owner: 'Operator/privacy owner',
        untilThen:
          'A parent who adds a child looks after that child’s record. Any other adult needs an invitation, and staff can review or end access.',
        decisions: ['DEC-004'],
        screen: { path: '/people', label: 'People' },
      },
      {
        question: 'What the public may see, and which messages go out by which channel',
        owner: 'Operator/privacy owner; Product owner',
        untilThen:
          'People choose in the app how they are told. Promotional email is off until a person turns it on.',
        decisions: ['DEC-012', 'DEC-062', 'DEC-099'],
        screen: { path: '/communications', label: 'Messages' },
      },
      {
        question: 'How long records and exports are kept, and the legal wording',
        owner: 'Operator/privacy owner',
        untilThen:
          'No customer record is deleted on a schedule. The link of a stored export stops working after a set time.',
        decisions: ['DEC-060'],
        screen: { path: '/reports/exports', label: 'Stored exports' },
      },
    ],
  },
  {
    id: 'connections',
    title: 'Outside services',
    items: [
      {
        question:
          'Who provides sign-in, card payments, messages, hosting, accounting and gate readers',
        owner: 'Technical lead/account owners',
        untilThen:
          'Integrations and settings shows which services are connected. The rest of the site works without the others.',
        decisions: ['DEC-013', 'DEC-018', 'DEC-019', 'DEC-020', 'DEC-021', 'DEC-022', 'DEC-023'],
        screen: { path: '/admin/integrations', label: 'Integrations and settings' },
      },
      {
        question: 'What comes over from the old system, and who signs it off',
        owner: 'Migration owner/operator',
        untilThen:
          'New records are written here only, unless the authority matrix names the old system.',
        decisions: ['DEC-014', 'DEC-067', 'DEC-068'],
        screen: { path: '/admin/migration', label: 'Migration' },
      },
      {
        question: 'Which optional features the park uses',
        owner: 'Product owner',
        untilThen: 'Each one stays off until someone turns it on in Capability switches.',
        decisions: ['DEC-016'],
        screen: { path: '/admin/capabilities', label: 'Capability switches' },
      },
    ],
  },
];
