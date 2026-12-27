# Architect: open-the-door

- **M1:** ADR-011. Parts by vitest's own shard, one gate job, deploy asks for the gate.
- **M2:** ADR-010, to be written before any code of M2 (browser session, two addresses).
- **Failure modes of M1:** a part that runs nothing, a file in no part, a renamed check that blocks
  releases. The first two fail the gate; the third fails a test.
