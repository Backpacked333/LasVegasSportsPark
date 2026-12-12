/**
 * What the parent-app redesign shows that depends on an open decision (redesign handoff README
 * "Open decisions"; §6.7 wording). One switch per item, read by the screens; flipping one is the
 * whole change once the decision is recorded. Nothing here fakes data: a switch that is off hides
 * the control (where INTERACTIONS says "hidden until the decision") or shows it in the purple
 * "Proposed" state.
 *
 * - `maybeAnswer`: "Maybe" as a game answer (handoff DEC-021; decision register DEC-064). The API
 *   already records `tentative` (`POST /v1/fixtures/{id}/availability`), so the design's control
 *   is offered as drawn: **Proposed behaviour**, **Pending decision** DEC-064.
 * - `guardianAnswers`: a parent answering for a child ("Is Maya going?"). The API lets a guardian
 *   holding `register` answer (the engineering mapping recorded under DEC-090): **Proposed
 *   behaviour**, **Pending decision** DEC-090.
 * - `wallet`: "Add to Wallet" on the pass (DEC-023): hidden, **Pending decision**.
 * - `playersNeeded`: "Enough to play" on Game day needs a players-needed figure per game (handoff
 *   open decision 6): hidden, **Pending decision**.
 *
 * "3 × $40" on the Pay sheet is no longer a switch here: it is the `pay_time_installments`
 * capability of the organization (SPK-PAY-018 **Proposed**, PA-16, DEC-117), and it is offered only
 * for a fee the API offers a plan for. "Team chat" on Game day is no longer a switch here: it is the `coach_messaging` capability of the
 * organization (SPK-COMMS-010 **Proposed**, PA-12, DEC-108), read from `GET /v1/me/permissions`.
 */
export const PROPOSED = {
  maybeAnswer: true,
  guardianAnswers: true,
  wallet: false,
  playersNeeded: false,
} as const;
