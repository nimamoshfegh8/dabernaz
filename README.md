# Dabernaz

Dabernaz’s authoritative room and financial backend is Cloudflare Pages Functions + D1 + the private Room Coordinator Durable Object. The legacy PHP and JSON-file Node.js backends are retained only for isolated tests and are fail-closed for room operations outside test mode. They are not production deployment alternatives.

## Daberna room rules

- Player count per room is uncapped; the retired 20-player limit does not apply.
- Each account may purchase at most five cards per round.
- The first successful purchase opens one fixed 150-second registration window. Later purchases never extend the deadline.
- At the deadline the server starts the round automatically when at least two distinct accounts have registered.
- With exactly one registered account, the server cancels the round and refunds every purchase in full, exactly once.
- The next round is not allowed to start alongside an active round in the same room.

Tournament entry limits are separate from regular Daberna room registration.

## Development and verification

Run \`npm test\` for repository checks. The Mission 7-C GitHub Actions workflows additionally exercise isolated local D1, Durable Object, Pages Service Binding, financial rollback/recovery, concurrency, and refund scenarios. These tests use synthetic accounts and a local-only D1 database.

## Deployment safety

Do not enable paid play or announce Production readiness until the Production Pages \`ROOM_COORDINATOR\` Service Binding points to a deployed, verified Room Coordinator Worker and its D1/DO bindings have passed the separate Production readiness process. No production deploy or migration is performed by the local CI workflows. Payment, deposits, withdrawals, paid entry and cash prizes remain disabled until a separately approved release. See \`README-CLOUDFLARE-FA.md\` and \`README.fa.md\`.
