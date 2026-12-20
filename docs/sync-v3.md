# Synch v3 remaining work

**Updated 2026-12-19** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.

Synch Managed switches all vaults at launch. Compatible clients use v3 on
self-hosted servers running Synch API **2026.12.15** or later. Keep
production defaults unchanged until [device validation](#real-device-validation)
and the [release checks](#rollout-sequence) are complete.

## Client compatibility

Persist each deployment's v3 status across restarts. Once a deployment
switches to v3, disable v2 on every subsequent connection, including
during the grace period. Use that state to select the [admission policy](sync-runtime.md#byte-accounting)
for offline scans and edits. Test offline creation followed by another
save or deletion before reconnecting to both v2 and v3 servers.

### Self-hosted upgrade grace period

Synch API **2026.12.15** is the first version that supports
v3. Allow **one calendar month** from the release of the v3-compatible
plugin for self-hosted operators to upgrade. Publish the deadline with that
release. Enforce the v3 minimum in the first plugin release after the grace
period and in subsequent releases. An installed grace-period build keeps
its compatibility policy when the date passes.

| Deployment | Clients released during the grace period | Clients released after the grace period |
| --- | --- | --- |
| Synch Managed | Require v3 at launch | Require v3 |
| Self-hosted server running v3 | Require v3 immediately and clear any upgrade notice | Require v3 |
| Supported self-hosted v2 server | Continue v2 reads and writes with an upgrade notice | Pause sync with `server_update_required` and preserve local edits |

For eligible v2 servers, show a persistent, non-blocking notice in
sync settings and a warning in the CLI. Explain that sync still works
and ask users to update the server to the latest version by the deadline.
Keep the minimum API version internal. The server enforces client version
requirements separately.

Only show server upgrade instructions for self-hosted URLs. If a Managed
server fails the compatibility check, pause sync and offer a retry. Keep
the plugin update prompt for client version errors.

Keep protocol names such as `v2` and `v3` internal. In settings, CLI output,
errors, release notes and guide URLs, describe the action users need to
take. Distinguish an upcoming update from a sync pause. Verify that neither
notice exposes a protocol name.

Link directly to the [upgrade guide](server-upgrade.md) on GitHub under
`https://github.com/hjinco/synch/blob/main/docs/`. Use the plugin locale
to select [Korean](i18n/server-upgrade.ko.md),
[Japanese](i18n/server-upgrade.ja.md), [German](i18n/server-upgrade.de.md),
[Simplified Chinese](i18n/server-upgrade.zh-CN.md) or
[Traditional Chinese](i18n/server-upgrade.zh-TW.md). Use the English guide
for the CLI and as the fallback. Each guide links to all translations.

Test both clients against a supported v2 server, then upgrade that server
without changing its address. Verify that the notice clears and local
edits survive. Restart and reconnect. Older self-hosted servers can omit
`apiVersion` from the handshake. Accept an absent field only during grace
and only before that deployment has used v3. Reject malformed values,
including explicit null. A downgrade or a Managed URL must never reopen v2.
After the grace period, verify that a paused client resumes after the server upgrade.

## Server cutover

### Release checks during sync

The server requires Obsidian plugin **0.8.0** or CLI **0.1.0** as configured in
[metadata.json](../apps/api/metadata.json). Publish the compatible plugin
before deploying this server. The self-hosted server upgrade grace period
does not extend these client minimums.

Every `hello` must include `clientType` and `clientVersion`. The
[message handler](../apps/api/src/server/modules/sync/websocket/control-message-handler.ts)
rechecks existing sessions before processing requests, including queued
commits. [Cloudflare](../apps/api/src/deploy/runtimes/cloudflare/durable-object-service.ts)
also checks restored sessions on wake. Unsupported or unidentified clients
receive `4406 update_required`. A socket still waiting for its first hello
can complete the handshake before sending sync operations.

Configure [RELEASE_ROLLOUT](../crates/sync-protocol/src/realtime/compatibility.rs)
with `first_v3` set to `2026.12.15`. Set `self_hosted_grace` to
`UpgradeGrace::new` with the minimum supported reported legacy version and
the actual plugin release date. Remove it in the first release after grace.
The global minimum always takes precedence, even for an absent field. Raise [MIN_SUPPORTED_API_VERSION](../crates/sync-protocol/src/realtime/version.rs)
to the v3 minimum only after the [grace period](#self-hosted-upgrade-grace-period).

### Legacy operations at cutover

At cutover, enforce these rules at both the transport and coordinator
boundaries.

| Legacy operation | Behavior after cutover |
| --- | --- |
| [`/blobs/{blobId}`](../apps/api/src/server/modules/sync/transfer/routes.ts) | Remove both GET and PUT. Disable new [internal staging](../apps/api/src/server/modules/sync/http/routes.ts) and use the v3 object GET for all downloads. |
| [`commit_mutations`](../apps/api/src/server/modules/sync/websocket/requests.ts) | Accept only the v3 schema, including for renames and deletes. Reject legacy `blobId` payloads before applying any item. |
| [`restore_entry_version` and `restore_entry_versions`](../apps/api/src/server/modules/sync/websocket/control-message-handler.ts) | Reject both legacy messages. Send restores through v3 `commit_mutations` with a mutation ID and source version ID per restore. |

Stop admitting v2 writes and drain coordinator operations. Keep v3 closed
if the drain fails. Prevent older instances from publishing revisions or
running legacy garbage collection against v3 data. Recheck queued requests
before serving them. Reject late publication of a staged v2 upload even if
its storage PUT finishes after cutover. Keep reservations charged until
[safe cleanup](#unresolved-put-recovery).

### Quota and accounting

At cutover, remove the per-file cap for every vault on every plan.
Set `policy.maxFileSizeBytes` to zero in `hello_ack` and `policy_updated`,
including after plan changes. Ignore the legacy column for reservations
and commits. Keep the logical length encrypted. Continue to enforce vault
quota, metadata capacity and the [format bounds](../crates/sync-content/src/v3.rs).
Distinguish these failures from the v2 `file_too_large` policy and from a
device deferring a [local read](sync-runtime.md#obsidian-snapshots).

Exercise every plan before and after cutover, including reconnects and
plan changes. Allow files above former caps within quota. Verify that only
size-blocked edits are requeued and that quota and format errors remain
distinct. Show remaining finite capacity as `max(0, limit − usage)`.

## Deployment validation

Run these checks on Node and Cloudflare with released clients and servers
and their predecessors. Test an upgrade from the previous server binary
using a populated vault. Measure upgrade time. Cover active, idle and new
vaults, including a vault first opened after cutover.

- Verify client minimums on new connections, reconnects, open sessions and
  Durable Object wake. Include unidentified clients. Preserve local edits
  when a connection is blocked.
- Attempt a late v2 PUT, a staged commit, rename, deletion, single restore
  and batch restore. Reject queued v2 operations without changing entries,
  history, receipts or cursors. Force a v3 upload failure and check that
  neither client retries on v2.
- Reconnect [devices with pending v2 work](../crates/sync-runtime/src/application/blocks/queue/upgrade.rs)
  against a server that rejects v2 writes. Include a lost reply followed by
  another save, an ambiguous restore and an evicted retry cache. Interrupt
  recovery across durable writes and check for duplicate revisions, lost
  edits and premature checkpoint advances.
- Re-enable sync after recovery and verify that the deployment still
  rejects v2 writes.

### Legacy reads

Verify that the old blob route serves neither GET nor PUT. Exercise
[current and retained v2 revisions](../crates/sync-runtime/src/application/blocks/legacy.rs) through
the v3 object GET on both clients. Check the original storage key,
ciphertext and decoded contents. Interrupt a large download and verify
cleanup and a fresh GET from byte zero. No retry may use the old route.

Rename and restore a `whole` revision without uploading content. Confirm
that its root ID and ciphertext stay unchanged. Edit it and check that
the original remains readable through `before_v3` history.

### Transfers and leases

Test [direct block reuse](../crates/sync-runtime/src/application/blocks/upload.rs)
against the deployed API. Interrupt the bodyless request and the commit
separately. Verify the client recovers the original receipt after the
transfer closes.

Exercise slow manifest transfers and session shutdown on both servers.
Check [lease renewal and cleanup](../crates/sync-runtime/src/application/blocks/manifest/lease.rs).
Expire a retained version before restart and verify that no partial file
is installed and the applied cursor stays before the unresolved change.
Interrupt verification, cancellation and commit with outstanding storage
I/O. Check that a later save survives a restart and a lost response.

### E2EE

Review the [authenticated formats](../crates/sync-content/src/crypto/v3.rs)
and [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md)
before launch. Check that deployed transfers expose no paths, plaintext
digests or content key versions. Verify access to legacy encrypted journals,
merge caches and history after retiring the v2 write path.

## Server recovery and cleanup

### Point-in-time recovery

Before a point-in-time restore, suspend mutations and physical deletion
outside the database being restored. Keep that barrier in place on restart.
Drain outstanding operations and reconcile the restored references against
the exact storage keys before resuming. Database recovery cannot restore
deleted object bodies. Flag missing bodies for repair and quarantine extra
keys until reconciliation and grace have completed.

### Direct read leases

Measure lease inserts, closes and cleanup during a many-note initial sync.
Consider removing the per-GET row only for direct `block` reads and only
if all three guarantees below hold on R2, S3 and local disk. Keep server
leases for `whole` objects, which have no storage generation and can
already be due for deletion when a historical read starts.

- Authorization checks a current or unexpired direct reference and captures
  the exact `live` storage generation in one transaction.
- Losing the last reference immediately after authorization still leaves
  the full grace period before physical deletion, even under quota pressure.
- Storage reads finish or are cancelled before grace can expire, counting
  from authorization and including queueing, stalls and slow clients.
  An 8 MiB size limit alone gives no time bound. Retries reauthorize.

### Unresolved PUT recovery

Verify [write recovery](../apps/api/src/server/engine/application/transfers/settlement.ts)
against production-equivalent R2 and S3. A remote GET returning 404 cannot
prove an interrupted PUT has stopped. Define an operational reconciliation
procedure for writes that remain indeterminate. Keep them pinned and charged
until there is reliable evidence of the outcome.

For outstanding v2 writes use the original whole key and legacy staging
rules. After cutover, only cleanup may follow settlement.

### Expiry and purge

Reconcile in key order and correct counters only if `usage_epoch` stayed
constant. Recheck orphaned keys after grace. Flag missing referenced objects for repair.

## Scaling metadata independently of bytes

Start the watcher before traversal and persist incoming events. Index entry
ID, normalized path, local stat, scan generation and pending work in Dexie
or SQLite. Replace the [full file list](../apps/obsidian-plugin/src/adapters/vault-adapter.ts)
with direct traversal of Obsidian's folder tree. Process at most 500 handles
per plugin batch and release each batch. A hidden folder's
adapter listing can allocate a full host array. Mark interrupted or
over-budget traversal incomplete and never infer deletions in that scope.
Check suspicious files and periodically rehash within budget.
Reconcile missing entries only after a complete scan and event drain.
Only previously installed, managed files can become deletion candidates.

Start with 100 changes per page over (R,T]. Persist the window and
continuation with each page. Entries moving beyond T are eligible next
time. Page absence cannot establish deletion. Compare query plans and
work per returned row for early and late pages.

- **Received cursor R** advances to T only after the final page and durable
  storage of authenticated metadata and outstanding work.
- **Inbox** keeps the latest revision, path, content reference, deletion flag,
  earliest unresolved sequence, path dependencies and deferral reason per entry.
  Preserve the original edit base across newer arrivals.
- **Applied cursor A** equals R when settled, otherwise the lesser of R and
  the earliest unresolved sequence minus one. Never advance it from the
  largest push acknowledgement. Reinclude files by ID and dependent paths.

If video 41 stalls and note 42 succeeds, persist R = 42 and A = 40. Retry
the pending video and query beyond 42 on reconnect. Advance A to 42 after
installation. Receiving metadata alone cannot complete a pending download.

### Per-vault database capacity

Validate the 1 TB target with synthetic metadata and bounded fixtures.
Model file count, version churn and retained bytes independently. Compare
one million 1 MB files with one thousand 1 GB files. Measure the margin
for publication and cleanup under production load. Account for history,
metadata, reservations and installation space separately. The 1 TB target
requires a larger quota than the 5 GB Plus limit or a self-hosted server.

Measure manifest history costs with reusable pages and again when all
page boundaries shift. For inline manifests, model 256 edges per
retained edit with one edit per
[five-minute bucket](../apps/api/src/server/engine/domain/replication/history-policy.ts)
over 365 days.

## Real-device validation

Run [V09](sync-runtime.md#phase-2-integrate-v3) once v3 is feature complete.
Exercise v2, v3 and the transition on CLI, Obsidian desktop and mobile.
Initialize both durable cursors from the last safe checkpoint. Test paged
reconciliation, interruption, moves, re-inclusion and pending v2 work.
Check vault boundaries, symlinks and local saves racing with publication.

On the CLI, verify open-file identity, disk reservations on Windows and
mounted directories, and writes through handles held across a move. Run
a scan between publication and the entry transaction. Check that a late
save survives in the captured file even after a restart.

### Plugin-only mobile support

Follow the [shared plugin checks](sync-mobile.md#validation) and
[operation matrix](sync-runtime.md#host-capabilities) on both Obsidian
platforms. Use `readBinary()` for whole-file snapshots without Node
filesystem access. Test exclusive admission, memory pressure, cancellation,
watcher events and snapshot verification. Measure the largest safe snapshot
per profile and compare note latency while an attachment is in flight.

Qualify streaming downloads and conditional binary replacement independently
of local upload limits. Keep unverified paths disabled.

Verify that [`appendBinary`](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
and installation avoid whole-file buffering, including in the native bridge.
Test disk exhaustion, path collisions, background termination and restart.
Do not enable a write path until these checks pass.

With insufficient space or unsupported writes, verify that other files
continue syncing and that the affected paths and local edits survive.
Check the reported reason and known size. Never infer a deletion from
an unreadable file or an incomplete installation.

### Encoding vectors

Use the [partition inputs and expected cuts](../crates/sync-content/tests/partition.rs),
[packed page digest](../packages/sync-runtime/tests/fixtures/v3.json)
and [Wasm compatibility tests](../packages/sync-runtime/tests/compatibility/v3.test.ts)
when validating the integrated writers on devices.

Compare cuts, digests, root kinds and reuse decisions across CLI and Wasm.
Include empty files, small notes, a multi-cut input under 8 MiB, an 8 MiB
block and a larger attachment. Verify that eligible oversized snapshots
run alone and ordinary scheduling resumes afterwards.

## Rollout sequence

1. Complete [deployment validation](#deployment-validation) and
   [real-device checks](#real-device-validation) before changing defaults.
2. Publish compatible plugin and CLI releases with the self-hosted grace
   period before enforcing [client minimums](#release-checks-during-sync).
3. [Switch the entire deployment](#server-cutover) without a per-vault
   activation job. Monitor sync failures, stuck edits and conflicts against
   the pre-launch baseline.
4. End the grace period. Require the v3 API for every deployment and remove
   temporary v2 writes, retries and file-size admission. Retain legacy reads,
   journal recovery, accounting and safe cleanup of existing objects.

## After launch

Track [key rotation](sync-key-rotation.md), [request batching](sync-batching.md),
[local block reuse and selective reads](sync-block-reuse.md#local-block-reuse),
[download resume](sync-download-resume.md) and
[adaptive scheduling](sync-runtime.md#phase-3-tune-from-measurements)
separately.
