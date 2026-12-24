# Senior engineer: park-redesign-2

Approach per phase:

1. Open each board for the phase (`designs/*.dc.html` in the handoff, or its rendered image) beside
   the current screen; list what moves, what is new and what each control reads.
2. For each control find the existing route (`docs/api/openapi.json`); only then decide whether
   backend is missing.
3. Add primitives to the app's `ui` folder with a gallery specimen (parent app) and a test.
4. Restructure the screen; move its tests; add the handoff's states (loading skeleton, empty,
   offline, error, locked).
5. Compare in the browser preview with the board at the board's frame size.

Tricky parts: Home keeps the payment-recovery pin and every section state while its layout is
replaced; the pay sheet must keep the "outcome being confirmed" rules of the obligation and
checkout screens; the staff Today screen is driven by the exceptions queue and the facility day
summary, which the readiness strip has to be composed from.

Second pass: per rule, read how the first pass drew it (the app READMEs' "Proposed behaviour"
lists), find the owning module, add the command behind its capability with tests, wire both
clients, extend the demo seed, then update the README statements from Proposed to Verified with
the test named.
