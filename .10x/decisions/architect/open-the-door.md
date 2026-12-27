# Architect: open-the-door

- **M1:** ADR-011. Parts by vitest's own shard, one gate job, deploy asks for the gate.
- **M2:** ADR-010. The API finishes the browser sign-in and keeps the refresh token in a cookie that
  only three routes read; every other route stays bearer only. Families and staff have two addresses.
- **M2 part 6:** ADR-012. Both sites come from one image and one release; `CUSTOMER_WEB` is the one switch,
  read by the API and the proxy. The API is under both addresses, so the cookie stays first-party.
- **Failure modes of part 6:** an image built for another client id, one name for both sites, a header or a
  file missing at the new address. The first two are refused before anything is replaced, the third puts
  the previous release back. A fault of the new name alone between releases is not seen by the watch yet.
- **Failure modes of M1:** a part that runs nothing, a file in no part, a renamed check that blocks
  releases. The first two fail the gate; the third fails a test.
