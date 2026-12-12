# CTO: park-redesign-2

- **Build.** The design is specific to this product and its API; there is nothing to buy. The work
  is front-end restructuring plus small backend additions in existing modules.
- **No new stack.** Same frameworks and libraries; no vendor SDK (identity, payments, messaging,
  wallet, storage stay ports, DEC-018 to DEC-020, DEC-023).
- **Risk taken knowingly:** a large change to both clients in one feature. It is cut into the
  handoff's phases, each of which ships by itself, so the work can stop after any phase.
- **Not decided here:** the handoff's eight open decisions; each is built behind a switch or left
  hidden (specification, "Open questions and the defaults taken").
