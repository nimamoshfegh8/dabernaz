# Production Room Coordinator preparation

## Status

This document and `wrangler.production.toml` are preparation artifacts only.
They do not provision a Worker, create a Durable Object namespace, apply D1
migrations, or change the Cloudflare Pages Production service bindings.

## Intended resource mapping

| Resource | Intended Production value |
|---|---|
| Worker | `dabernaz-room-coordinator-production` |
| Worker config | `workers/room-coordinator/wrangler.production.toml` |
| D1 binding | `DB` |
| D1 database | `dabernaz-db` |
| D1 database ID | `ca8c0797-b0d1-462d-93bc-e4f77a209354` |
| Durable Object binding | `ROOMS` |
| Durable Object class | `RoomCoordinator` |
| Pages Service Binding name | `ROOM_COORDINATOR` |
| Pages Service Binding target | `dabernaz-room-coordinator-production` |
| Public workers.dev hostname | Disabled |
| Cron | Once per minute |

## Mandatory order before applying this configuration

1. Produce a complete Production D1 export and retain two protected copies.
2. Restore the exact export to an isolated D1 database and compare every table,
   row count, user balance, transaction amount, wallet request, and financial
   room record.
3. Run `integrity_check` and foreign-key validation on the restored copy.
4. Rehearse migrations 0000 through 0004 against that populated restored copy.
5. Verify the migration trackers and prove that migration 0004 is applied once.
6. Review the Worker source, D1 binding, Durable Object class, scheduled
   reconciliation and alarm behavior, then run only safe read-only probes.
7. Record a separate explicit Production activation approval.

## Important deployment boundary

The `[[migrations]]` block creates a new SQLite Durable Object class namespace
when the Worker is deployed. Therefore it is not harmless preparation to run
`wrangler deploy`: deployment is a Production resource change.

Likewise, adding the `ROOM_COORDINATOR` binding to Cloudflare Pages Production
changes the configuration used by later deployments. It has deliberately not
been applied in this mission.

The existing Preview Worker, Preview D1 database, Pages Access policy, email
allowlist, and Production Pages settings must remain unchanged.

## Fail-closed and read-only validation

Before any paid-room operation is enabled, verify:

- Pages health returns HTTP 200 and `readiness=ready`.
- The Pages Service Binding points to the Production Worker, not Preview.
- Worker health confirms Production D1 schema v4 and the transaction
  `round_id` column.
- The Durable Object namespace reports ready.
- Wallet and tournament idempotency tables exist.
- An authenticated, non-mutating room GET succeeds.
- Missing Worker, missing binding, or unready schema returns a fail-closed
  response; no Node/PHP fallback may process a paid operation.
- No purchase, refund, payout, balance adjustment, or financial write is used
  for readiness testing.

## Rollback boundary

Worker code rollback does not roll back D1 schema or Durable Object storage.
Never restore a pre-migration D1 snapshot over a database containing newer
transactions unless a separately approved reconciliation proves that no
post-backup user data would be lost.

Keep this configuration file undeployed and unmerged until the separate
Production release approval is granted.
