# Security decisions: park-redesign-2

- Review of lanes A to D: `.10x/reviews/2026-12-12-security-review.md`. Findings 1 to 10 fixed
  (`.10x/decisions/sde/park-redesign-2-review-fixes.md`); 11 to 13 left for the owner.
- Profile photos were not built: a safe slice needs upload validation and re-encoding, a media
  port refused in production and audited reads of a child's photo (lane E record).
- The pass symbol encodes the pass reference only, made on the device (lane E record).
- Money document links: 32 random bytes, hash stored, 10 minutes, no-store; behind a future proxy
  the query string must not be logged (deployment requirement, finding 12).
