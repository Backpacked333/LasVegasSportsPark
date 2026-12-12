# Engineering manager: park-redesign-2

Two lanes, each in its own checkout, merged into the feature branch phase by phase.

| Lane   | Order                               | Owns                                 |
| ------ | ----------------------------------- | ------------------------------------ |
| Parent | Phase 0 and 1, then 2, then 3       | `apps/mobile`, its backend additions |
| Staff  | Phase 0 and 4, then 5, then 6, 7, 8 | `apps/staff`, its backend additions  |

Number ranges, so the lanes never pick the same identifier:

| Thing                           | Parent lane        | Staff lane         |
| ------------------------------- | ------------------ | ------------------ |
| Migrations in a module range    | next free even     | next free odd      |
| Decision records                | DEC-108 to DEC-119 | DEC-120 to DEC-139 |
| Proposed amendments             | PA-12 to PA-19     | PA-20 to PA-29     |
| Demo ports (`DEMO_PORT_OFFSET`) | 100                | 200                |

Each phase ends with: targeted tests green, the app's type check and lint clean, the phase's rows in
`docs/design/park-redesign-2.md` updated, a list of backend added. The full `pnpm verify` runs on
the feature branch after each merge.
