/**
 * What the parent-app redesign shows that depends on an open decision (redesign handoff README
 * "Open decisions"; §6.7 wording). One switch per item, read by the screens; flipping one is the
 * whole change once the decision is recorded. Nothing here fakes data: a switch that is off hides
 * the control (where INTERACTIONS says "hidden until the decision") or shows it in the purple
 * "Proposed" state.
 *
 * - "Maybe" as a game answer is no longer a switch here: it is the organization's `tentative_rsvp`
 *   capability (PA-14, DEC-064), read from the API by `features/today/tentative.ts`.
 * - `guardianAnswers`: a parent answering for a child ("Is Maya going?"). The API lets a guardian
 *   holding `register` answer (the engineering mapping recorded under DEC-090): **Proposed
 *   behaviour**, **Pending decision** DEC-090.
 * - `instalments`: "3 × $40" on the Pay sheet (handoff open decision 2). No price rule states an
 *   instalment option to a customer, so the control is hidden: **Pending decision**.
 * - `wallet`: "Add to Wallet" on the pass (DEC-023): hidden, **Pending decision**.
 * - "Enough to play" is no longer a switch here either: the API states `playersNeeded` on the game
 *   while the organization's `enough_to_play` capability is on (PA-15, DEC-112); Game day shows
 *   what it is given.
 * - `teamChat`: "Team chat" on Game day needs a messaging API (handoff open decision 8): shown as
 *   a disabled "Proposed" control, **Pending decision**.
 */
export const PROPOSED = {
  guardianAnswers: true,
  instalments: false,
  wallet: false,
  teamChat: false,
} as const;
