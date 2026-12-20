# Synch v3 tasks after v2 support ends

## Self-hosted upgrade grace period

Start this checklist with the first plugin release after the one-month self-hosted upgrade grace period.
Leave installed builds on their original policy.

- [ ] Remove [self_hosted_grace](../crates/sync-protocol/src/realtime/compatibility.rs)
  and set [MIN_SUPPORTED_API_VERSION](../crates/sync-protocol/src/realtime/version.rs)
  to **2026.12.15** for new releases.
- [ ] Remove the upcoming-deadline notice from the plugin and CLI. Verify
  that an older self-hosted server or a missing API version pauses sync,
  preserves local edits and allows sync to resume after the server upgrade.

## Retire server operations

- [ ] Stop accepting v2 writes on Node and Cloudflare. Drain in-flight work
  and reject queued legacy requests before they change vault state. If
  draining fails, pause writes until outstanding operations are reconciled.
- [ ] Remove the legacy [blob GET and PUT routes](../apps/api/src/server/modules/sync/transfer/routes.ts)
  and [internal upload staging](../apps/api/src/server/modules/sync/http/routes.ts).
  Prevent a late PUT from publishing a revision. Keep unresolved uploads
  pinned and charged until [settlement](../apps/api/src/server/engine/application/transfers/settlement.ts)
  confirms the outcome, then clean them up using the original storage keys.
- [ ] Remove legacy commit and restore handlers from the [WebSocket API](../apps/api/src/server/modules/sync/websocket/requests.ts)
  and [coordinator](../apps/api/src/server/modules/sync/coordinator-api.ts).
  Reject an entire batch containing a legacy mutation before applying any item.
- [ ] Verify that rejected uploads, renames, deletions and single or batch
  restores leave entries, history, receipts and cursors unchanged. Repeat
  after a restart and a Cloudflare Durable Object wake.

## Retire client writes

- [ ] Remove v2 upload, commit, restore, retry and per-file admission paths
  from the plugin and CLI. Retain recovery for [pending legacy edits](../crates/sync-runtime/src/application/blocks/queue/upgrade.rs).
- [ ] Reconnect with a lost commit reply and a newer local save. Interrupt
  recovery and restart. Verify that the latest edit survives, no revision
  is duplicated and the checkpoint stays behind unresolved work.
- [ ] On both clients, read and restore [current and historical v2 files](../crates/sync-runtime/src/application/blocks/legacy.rs)
  through the v3 object API. Verify access to encrypted journals and merge
  caches. Interrupt a download and confirm that retries never use the retired route.
