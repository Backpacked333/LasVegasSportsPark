# Architect: open-the-door

- **M1:** ADR-011. Parts by vitest's own shard, one gate job, deploy asks for the gate.
- **M2:** ADR-010. The API finishes the browser sign-in and keeps the refresh token in a cookie that
  only three routes read; every other route stays bearer only. Families and staff have two addresses.
- **M2 part 6:** ADR-012. Both sites come from one image and one release; `CUSTOMER_WEB` is the one switch,
  read by the API and the proxy. The API is under both addresses, so the cookie stays first-party.
- **Failure modes of part 6:** an image built for another client id, one name for both sites, a header or a
  file missing at the new address. The first two are refused before anything is replaced, the third puts
  the previous release back. A fault of the new name alone between releases is seen by the watch (part 9).
- **M2 part 7:** ADR-013. Screens are loaded one by one, three phone parts and the fonts have browser files,
  compression happens in the build, and the size is a check.
- **Failure modes of part 7:** a file that a release removed, a connection that ends before a screen is
  there, an icon missing from the small font. The first two are told apart and answered in the screen's own
  place; the third fails a test.
- **Failure modes of M1:** a part that runs nothing, a file in no part, a renamed check that blocks
  releases. The first two fail the gate; the third fails a test.
- **M2 part 8:** ADR-014. The screens keep React Native's words; one patch of the browser library
  translates them. The path from the link to a paid place is a check in three engines.
- **M2 part 9:** ADR-015. The session's cookie can come from no other address, and signing out makes a copy
  worthless even where the service cannot be told. Each app is known to our sign-in page by one address.
- **M3:** ADR-016. One new read answers what is open to a family; the commands stay those of the customer app.
- **Failure modes of M3:** a place that goes while people talk, a hold that runs out before the money is counted, a
  payment without an answer. All three are answered by the commands as today; the screen only has to say so.
