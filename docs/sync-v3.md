# Synch v3 remaining work

**Updated 2026-12-19** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.

The [runtime foundation](sync-runtime.md#phase-1-runtime-foundation) and
[V01–V08](sync-runtime.md#phase-2-integrate-v3) are complete. The
[engine integration TODO](#engine-integration-todo) is complete through
E18 in isolated builds. Production clients still negotiate v2. Track
server enforcement, real devices and release work in the
[rollout sequence](#rollout-sequence).

Synch Managed switches all vaults to v3 at launch. Self-hosted servers
switch when their operators upgrade. During the [grace period](#self-hosted-upgrade-grace-period),
keep supported self-hosted v2 servers usable and prompt users to upgrade.

After cutover, read existing v2 files and history in place and write new
content in v3. Remove per-file plan limits while enforcing vault quotas
and format bounds. For the 1 TB vault target, keep work per change
independent of vault size. Both Obsidian clients read local binary files
through [whole-file snapshots](sync-runtime.md#obsidian-snapshots).
The CLI supports streaming local reads. Select writes by
[host capability](sync-runtime.md#host-capabilities).

## 1. Lessons from drive services

- [Dropbox sync](https://dropbox.tech/infrastructure/-broccoli--syncing-faster-by-syncing-less)
  and [E2EE](https://dropbox.tech/security/end-to-end-encryption-for-dropbox-teams)
  inform the separation of metadata, independently authenticated blocks and file order.
- [Proton Drive](https://github.com/ProtonDriveApps/sdk/blob/042b19f5c46a7bf1713178ee06f560fd7d63137f/client/js/src/internal/upload/streamUploader.ts#L20-L69)
  motivates independent bounds for block size, queue depth and concurrent requests.
  Progress events carry IDs and numbers only.
- [Google Drive changes](https://developers.google.com/workspace/drive/api/guides/manage-changes)
  and [streaming](https://support.google.com/drive/answer/13401938?hl=en)
  inform durable checkpoints and device-specific download policies.
- [OneDrive differential sync](https://learn.microsoft.com/en-us/sharepoint/network-utilization-planning)
  and [item limits](https://support.microsoft.com/en-us/onedrive/restrictions-and-limitations-in-onedrive-and-sharepoint)
  motivate measuring changed bytes and item count separately.
- [Seafile](https://manual.seafile.com/latest/develop/data_model/) and
  [Nextcloud](https://docs.nextcloud.com/server/stable/admin_manual/desktop/troubleshooting.html)
  inform content-defined boundaries and adaptive transport concurrency.
  Network conditions must never change cuts during a transfer.

## 2. Engine integration

The [scheduled v3 queue](../crates/sync-runtime/src/application/blocks/queue.rs)
transfers files, handles renames and deletions, and supports
[verified previews and Markdown merges](sync-runtime.md#history-and-merges).
The CLI and Obsidian share the queue and resource budget.

### Engine integration TODO

Keep the supported [v2 paths](#legacy-compatibility) working. The automated
checks below use simulated Obsidian hosts. Run V09 on real devices after
v3 is feature complete.

Run targeted Rust tests with `cargo nextest run --locked -p sync-runtime <filter>`.
For end-to-end coverage, use `pnpm -C tests/sync-e2e test:fixed` for the
[isolated v3 builds](sync-runtime.md#phase-1-exit-check) and
`pnpm build:wasm` followed by `pnpm -C tests/sync-e2e test:e2e` for v2.

#### Pull and selection

- [x] **E01. Route isolated pulls by protocol.** CLI `pull` and Wasm
  `pullOnlyOnce` use the [isolated socket](../crates/sync-runtime/src/application/isolated.rs)
  and the store and rules captured at admission. The [replica tests](../tests/sync-e2e/fixed/replica.test.ts)
  cover `whole`, `block` and `manifest` on both hosts, zero uploads and
  commits, untracked files, pending edits, cancellation and store switches.
  A [late local edit](../crates/sync-runtime/src/application/blocks/tests/scheduled/changes.rs)
  cannot trigger a merge or conflict copy. A deferred revision leaves the
  v3 pull incomplete and the cursor before the gap.
- [x] **E02. Authenticate legacy deletions.** The [pull queue](../crates/sync-runtime/src/application/blocks/queue/changes.rs)
  authenticates v2 deletions by entry, revision, operation and any historical
  blob ID. It verifies the installed file before moving it to trash.
  [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/legacy.rs)
  cover swapped metadata, unknown IDs, path reuse and repeated deletions.
  [CLI](../tests/sync-e2e/fixed/replica.test.ts) and [Obsidian](../tests/sync-e2e/harness/obsidian.ts)
  tests cover local edits and interrupted deletion across an upgrade.
- [x] **E03. Keep independent entries moving.** The [pull queue](../crates/sync-runtime/src/application/blocks/queue/pull.rs)
  defers entries awaiting resources, host support, an available key or
  a path held by another entry. Invalid pages, failed authentication and
  cancellation stop the pull. [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/deferred.rs)
  cover key selection, legacy sizes, path reuse and targeted reads.
  The [replica test](../tests/sync-e2e/fixed/replica.test.ts) installs
  100 notes across two pages, then closes the gap by fetching only the
  blocked attachment. The first release supports [one key version](#e2ee).
- [x] **E04. Replay changes in file selection.** The [v3 queue](../crates/sync-runtime/src/application/blocks/queue/selection.rs)
  saves excluded revisions before advancing the cursor. On re-inclusion
  it checks the latest state of each affected ID in the same snapshot as
  the incremental pull. [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/selection.rs)
  cover pending edits, stale revisions and deletions. A [101-entry test](../crates/sync-runtime/src/application/blocks/tests/scheduled/legacy.rs)
  covers path reuse across batches. [Replica tests](../tests/sync-e2e/fixed/replica.test.ts)
  cover restart at an unchanged cursor, interrupted downloads, marker
  write failures and removal of a symlink on CLI. [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  cover local edits during a move and path reuse after a v2 deletion.

#### Managed settings and conflicts

- [x] **E05. Sync managed Obsidian settings.** Apply [category rules](../crates/sync-runtime/src/rules/mod.rs)
  during scan, upload, pull and [settings restore](../crates/sync-runtime/src/application/blocks/queue/config.rs).
  Recheck local ownership, bytes and selection before publication. Recover
  canceled deletions across restarts and replay newly enabled categories at
  the current cursor. The [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  cover v2 content, binary themes, private paths, concurrent edits and
  disabling a category during an active transfer on both host profiles.
- [x] **E06. Protect unrecorded local saves.** Recheck ownership and
  live bytes before replacement, rename and deletion. [Rescan the source](../crates/sync-runtime/src/application/blocks/rescan.rs)
  against its original edit base after a conditional write loses a race.
  [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/changes.rs)
  cover a new owner, late edits and a save larger than the reader limit.
  [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts) include delayed
  watcher events, unchanged timestamps, v2 bases and restart on both
  simulated platforms. Repeat on real devices in V09.
- [x] **E07. Honor the device conflict policy.** After verifying both
  sides and attempting a clean merge, [apply the device setting](../crates/sync-runtime/src/application/blocks/queue/changes.rs).
  [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/changes.rs)
  cover overlapping Markdown edits, clean merges, failed reads, capacity
  limits and retry. [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  cover both policies, binary edits and a restart after publication.
  The existing conflict pane recognizes synced v3 copies. See
  [history and merges](sync-runtime.md#history-and-merges).
- [x] **E08. Reconcile competing moves and edits.** [Resolve names and edits](../crates/sync-runtime/src/application/blocks/queue/changes/plan.rs)
  by entry ID. Reuse the [current content](#v3-write-paths) for a rename
  only after verification. [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/moves.rs)
  cover late saves, occupied paths and interrupted moves and merges.
  [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts) exercise both
  arrival orders for renames, edits, deletions and competing destinations
  on two replicas. See [competing moves](sync-runtime.md#competing-moves).
- [x] **E09. Reconcile stale uploads before retry.** [Hold the rejected upload](../crates/sync-runtime/src/application/blocks/receipt.rs) until
  pull verifies a newer revision. [Recheck the local file](../crates/sync-runtime/src/application/blocks/queue/stale.rs)
  against the original base before merging. [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/stale.rs)
  cover interrupted recovery, late saves, missing listings and receipt
  expiry. [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts) verify
  one accepted commit after two remote edits and receipt replay after
  restart. See [upload recovery](sync-runtime.md#stale-uploads-and-lost-acknowledgements).

#### History and offline work

- [x] **E10. Restore one retained version.** [Single-file restore](../crates/sync-runtime/src/application/blocks/restore.rs)
  authenticates the selection and commits its original reference with
  the version ID and a durable mutation ID. [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  cover all three root kinds without a PUT, restart, stale edits, foreign
  versions and [Auto labeling](#history). [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/restore.rs)
  cover tombstones, expired sources and receipt recovery.
- [x] **E11. Restore deleted entries in batches.** [Deleted-file restore](../crates/sync-runtime/src/application/blocks/restore/deleted.rs)
  reuses E10 for up to 100 mutations per request under the
  [commit and receipt rules](#upload-retry-and-commit). [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  cover mixed results, occupied paths, concurrent restores, 101 selections
  and restart before and after acceptance. The [deleted files dialog](../apps/obsidian-plugin/src/ui/settings/modals/deleted-files-modal.ts)
  reports individual failures. [Recovery](sync-runtime.md#restoring-deleted-files)
  never resubmits an ambiguous restore automatically.
- [x] **E12. Verify offline drafts across restart.** [Obsidian tests](../tests/sync-e2e/fixed/offline.test.ts)
  expire the cached token and exercise the [local sealer](../crates/sync-runtime-wasm/src/local.rs)
  without a refresh. After reopening Dexie, the sender commits each final
  change once. A second device verifies creates, edits, renames and deletions.
  If the key is missing, the previous draft and newer file survive until
  a scan with the key recovers the edit. Both simulated hosts use
  IndexedDB in memory. Real-device checks remain in V09.
- [x] **E13. Verify single-key safety.** [Drafts](../crates/sync-runtime/src/mutation/draft.rs),
  [sessions](../crates/sync-runtime/src/application/blocks/session.rs)
  and history share the [single-key policy](#e2ee).
  [Runtime tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/keys.rs)
  cover unsupported metadata and content keys, interrupted uploads and
  restore retries. [Manifest recovery](../crates/sync-runtime/src/application/blocks/tests/manifests/journal.rs)
  preserves the saved plan until the matching key is available.
  [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  verify preview and restore after the key becomes available again.
  [Deleted files](sync-runtime.md#restoring-deleted-files) remain pageable
  when an entire page requires another key.

#### Upgrade and recovery

- [x] **E14. Reconcile pending v2 outcomes.** [The queue](../crates/sync-runtime/src/application/blocks/queue/upgrade.rs)
  applies the [upgrade rules](#upgrading-a-device-with-pending-work)
  on both pull and push. [Restart tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/upgrade.rs)
  cover accepted, unsent and uncertain changes, including saves made
  after dispatch. [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts)
  exercise a lost v2 reply against the server. An [isolated replica](../tests/sync-e2e/fixed/replica.test.ts)
  leaves interrupted writes for normal recovery.
- [x] **E15. Convert confirmed unsent work.** [Conversion](../crates/sync-runtime/src/application/blocks/queue/upgrade/convert.rs)
  saves the authenticated base and one editable v3 draft together.
  [Restart tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/conversion.rs)
  interrupt both sides of that write for edits, renames and deletions.
  They cover missing sizes, later saves and [size-only blocks](#7-quota-and-accounting).
  [Obsidian tests](../tests/sync-e2e/harness/obsidian.ts) also cover a
  [restore](../crates/sync-runtime/src/application/blocks/restore.rs)
  selected from a v2 listing and a reconnect with only a size warning.
- [x] **E16. Recover interrupted planning and dispatch.** The [upload attempt](../crates/sync-runtime/src/application/blocks/attempt.rs)
  pins the source, base, keys, partition version and operation before scanning.
  The [declaration journal](#client-declaration-journal) belongs to that operation.
  [Restart tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/attempts.rs)
  interrupt scanning, dispatch and commit. [Declaration tests](../crates/sync-runtime/src/application/blocks/tests/manifests/journal.rs)
  cover lost replies and mismatched cursors. A [Wasm restart](../tests/sync-e2e/fixed/transfers.test.ts)
  checks a same-size save with an unchanged timestamp.
- [x] **E17. Recover installations outside the next listing.** The
  [installation journal](#interruption-and-installation) reopens omitted
  entries and reconciles superseded revisions. [Restart tests](../crates/sync-runtime/src/application/blocks/tests/scheduled/recovery.rs)
  cover interrupted moves, conflict copies, partial writes, later saves
  and a second interruption between revisions. [Manifest tests](../crates/sync-runtime/src/application/blocks/tests/manifests.rs)
  exercise lease expiry. [CLI tests](../crates/sync-native/src/vault/conditional.rs)
  cover trash retention, late writes and manual cleanup.
- [x] **E18. Verify the integrated engine.** The [upgrade tests](../tests/sync-e2e/fixed/upgrade.test.ts)
  pair the CLI with desktop and mobile Obsidian peers. Each peer edits a
  note and creates an attachment offline on v2. After the server restarts
  and the CLI writes on v3, cancel the peer after a successful block PUT.
  Reopen its store, verify the saved upload and finish without resending
  that block. Both clients agree on bytes, paths, entry IDs, revisions and
  cursor 4. A second sync leaves no pending work or duplicate commits.
  The [transfer tests](../tests/sync-e2e/fixed/transfers.test.ts) distinguish
  retry deadlines, cancellation, quota, disk space and unsupported writes.

On 2026-12-19, 215 isolated tests and 82 regular v2 tests passed. The v2
run skipped 128 v3 cases. The [upgrade server](../packages/sync-testkit/src/server.ts)
runs the same checkout twice on one origin and data directory. The first
process advertises `2026.12.14` and the second advertises the current API
version. This exercises client negotiation and recovery. Old server binary
migration, production write enforcement and [V09](#rollout-sequence) remain
separate release checks.

### Local file reads

Apply the [runtime verification rules](sync-runtime.md#host-capabilities)
at the [shared vault writer](../crates/sync-runtime/src/vault.rs) boundary.
Use [whole-file snapshots](#obsidian-snapshots) on both Obsidian platforms
and bounded reads on the CLI. Repeat the E06 races on actual devices in V09.

### v3 write paths

All new commits use v3 revision metadata, even when
they reference an existing `whole` object.

| Operation | Content transfer | Committed reference |
| --- | --- | --- |
| Create, edit, merge or publish a conflict copy | Plan and seal a v3 transfer | `block` or `manifest` |
| Rename without changing content | None | Exact current root of this entry |
| Restore an authorized file version | None | Exact root of the retained version of this entry |
| Delete or restore a tombstone | None | Null |

Only a rename or authorized restore can carry forward a `whole` root.
An unpublished v2 blob, a local cache hit or a matching file hash cannot
authorize reuse. A rename with changed bytes follows the edit path.
For a metadata-only operation, verify the selected revision and commit
directly without opening a transfer.

## 3. Manifest integration and key handling

### Page format and compatibility

The [journal](#client-declaration-journal) preserves [block and page reuse](sync-block-reuse.md#page-reuse)
decisions across restarts. The [native](../crates/sync-native/src/session/manifest.rs)
and [Obsidian](../apps/obsidian-plugin/src/adapters/dexie-store/plan-index.ts)
scratch indexes belong to a single attempt. Obsidian removes them after
planning and reclaims abandoned scans after 24 hours on the next scratch open.

Restart an interrupted scan from byte zero. Resume a transfer only after
revalidating the source and checking the server’s progress. Defer unknown
format or partition versions without touching the installed file.

### E2EE

The first v3 release supports vault key version `1`. Keep metadata and
content key versions in the authenticated formats. For renames and
restores, preserve the original content key version. Keep unknown legacy
lengths and digests unknown.

Defer affected work if a required key is missing or its version is
unsupported. Never substitute version `1` for an unknown version.
Authentication failure with an available key still stops the pull.
Recheck key versions before reusing saved work on resume. Keep paths,
plaintext digests and content key versions out of transfer fields.
Review the [authenticated formats](../crates/sync-content/src/crypto/v3.rs)
and [compatibility vectors](#encoding-vectors) before launch.
[Multiple keys and rotation](sync-key-rotation.md) are planned after v3.

## 4. Working memory

The [runtime plan](sync-runtime.md#implementation-todo) owns client limits,
[byte accounting](sync-runtime.md#byte-accounting), [scheduling](sync-runtime.md#scheduling-and-backpressure)
and [validation](sync-runtime.md#validation). Use its fixed profiles for
integration tests. Qualify each host path before changing production defaults.

### Obsidian snapshots

Use the same [`readBinary()` path](sync-runtime.md#obsidian-snapshots) on
desktop and mobile for scans, uploads, verification and recovery. Keep
Node filesystem access out of the plugin. Include [upload compatibility](sync-runtime.md#initial-limits)
for v2 and v3 in the device rollout decision.

### Legacy reads

Before enabling v3 writes, verify [legacy reads](sync-runtime.md#legacy-reads)
for current and retained revisions, including [exclusive admission](sync-runtime.md#exclusive-admission)
on Obsidian. These reads remain necessary after the v2 server grace period.

The direct object GET identifies the root in the path and takes only
`entryId` and `revision` in the query. The server sets `Content-Length`
from the blob catalog and checks the byte count while streaming. It rejects
any chunk that would exceed the recorded size and detects a short read at EOF.

The CLI streams into private staging. Obsidian uses `requestUrl()` on both
platforms. The plugin checks the returned length against `rootCipherBytes`
before decryption, after the host has buffered the response. Both clients
verify the final authentication tag and any available digest before
exposing plaintext.

## 5. Transfer protocol

### Release checks during sync

In the first v3 server release, set both client minimums in
[metadata.json](../apps/api/metadata.json) to the first published v3
plugin and CLI releases. Enforce them at each deployment's cutover.

Require `clientType` and `clientVersion` before `hello_ack`. Extend the
[hello check](../apps/api/src/server/modules/sync/websocket/control-message-handler.ts)
and [restored session check](../apps/api/src/deploy/runtimes/cloudflare/durable-object-service.ts)
to close unidentified clients with `4406 update_required`. Revalidate
open sessions before accepting further operations at cutover.

Configure [RELEASE_ROLLOUT](../crates/sync-runtime/src/realtime/compatibility.rs)
with the first production v3 API version and the supported self-hosted
v2 minimum. Raise [MIN_SUPPORTED_API_VERSION](../crates/sync-runtime/src/realtime/version.rs)
to the v3 minimum only after the [grace period](#self-hosted-upgrade-grace-period).

[Reconcile pending v2 work](#upgrading-a-device-with-pending-work) before
the first v3 writes.

### Legacy operations at cutover

At cutover, enforce these rules at both the transport and coordinator
boundaries.

| Legacy operation | Behavior after cutover |
| --- | --- |
| [`/blobs/{blobId}`](../apps/api/src/server/modules/sync/transfer/routes.ts) | Remove both GET and PUT. Disable new [internal staging](../apps/api/src/server/modules/sync/http/routes.ts) and use the v3 object GET for all downloads. |
| [`commit_mutations`](../apps/api/src/server/modules/sync/websocket/requests.ts) | Accept only the v3 schema, including for renames and deletes. Reject legacy `blobId` payloads before applying any item. |
| [`restore_entry_version` and `restore_entry_versions`](../apps/api/src/server/modules/sync/websocket/control-message-handler.ts) | Reject both legacy messages. Send restores through v3 `commit_mutations` with a mutation ID and source version ID per restore. |

### Upload by root kind

Test [direct block reuse](../crates/sync-runtime/src/application/blocks/upload.rs)
against the deployed API. Interrupt the bodyless request and the commit
separately. Verify the client recovers the original receipt after the
transfer closes.

[Obsidian block reuse](../crates/sync-runtime/src/application/blocks/manifest/source.rs)
uses the admitted snapshot for all block ranges. The [shared fixture](../crates/sync-content/tests/support/prior.rs)
checks that Wasm with Dexie and the CLI with SQLite select the same block
from the last of nine synthetic pages and reuse it twice. Verify storage
pressure and cancellation on real devices during [V09](sync-runtime.md#phase-2-integrate-v3).

### Upload retry and commit

[Manifest recovery](../crates/sync-runtime/src/application/blocks/manifest.rs)
checks the transfer and revalidates the source. For an open transfer with
a missing root, the [journal](#client-declaration-journal) identifies the
next work. A changed file can return to the edit queue after cancellation.
A complete root can be sealed. If the source changed while the attempt
was still sending, cancel the previous transfer before replacing the edit.
Once a commit could have been sent, keep the original mutation ID and
encrypted metadata until an acknowledgement, authenticated echo or
definitive rejection resolves it.

If the source changed after the commit marker was written, first cancel
the transfer. [Cancellation](../apps/api/src/server/engine/application/transfers/session.ts)
preserves completed commits. After cancellation succeeds, replay the exact
request within the receipt window. The [server](../apps/api/src/server/engine/application/entries/commit-v3.ts)
checks the receipt first. An accepted receipt advances the base and keeps
the later save queued. An identity-checked `invalid_upload` or
`upload_expired` rejection within that window reopens the edit. If
cancellation or receipt lookup is inconclusive, keep the original journal.

If the server still needs a previously attempted object, retry only the
original ciphertext after checking its length and digest. If those bytes
were evicted or an older client left no cursor, cancel the unfinished
transfer and replan with a new mutation ID and fresh IDs for new objects.
This replacement can reuse verified content from the committed base.
Never change a declaration in place or infer commit failure from eviction.

Batch up to 100 mutations per WebSocket request. Journal the exact
[v3 mutation](../crates/sync-runtime/src/realtime/protocol/v3.rs) per item,
including the source version ID for restores. Replay each unresolved item
with its original ID, encrypted metadata and reference.

After the 24-hour receipt window, fetch the current revision and reconcile
with the journal before retrying. An absent receipt cannot prove failure.
Never rebase an ambiguous restore automatically.

### Download by root kind

Authenticate the revision before dispatching reads. Plan disk space from
its logical length when known. Manifest size cannot predict assembled size.

- **Legacy roots.** Route current and historical `whole` reads through
  the [direct object GET](../crates/sync-runtime/src/transport/v3/download.rs)
  with the entry ID and revision. Use the [v2 decoder](#legacy-reads).
- **Manifests.** Route history, preview and recovery reads through the
  [manifest reader](../crates/sync-runtime/src/application/blocks/manifest/download.rs).
  Verify [read lease](../crates/sync-runtime/src/application/blocks/manifest/lease.rs)
  renewal and cleanup during slow transfers and session shutdown on both servers.

## 6. Client journal and history

### Client declaration journal

The [entry transaction](../crates/sync-runtime/src/store/ops/commit_push.rs)
records three phases in the local `v3UploadAttempt` field. The guard binds
the operation to the vault, entry, source path, length and digest, base
revision, references, sealed metadata, key versions and partition version.
The guard stays local and detects mismatches across restarts.
Replaying a revision still requires authenticating the encrypted metadata.

1. **Planning** starts before opening the source for partitioning. The draft
   remains editable. A new scan uses a new ID and discards unfinished parts.
   The next file scan rechecks the digest even when size and mtime match.
2. **Sending** starts after the final root and any declaration parts are
   durable. A conditional write replaces the provisional reference and
   keeps the same ID. A newer edit prevents the old plan from dispatching.
3. **Committing** starts after verifying the live file and before sending
   the first commit. A lost reply follows [receipt recovery](#upload-retry-and-commit).
   Treat older dispatched records without a phase as potentially committed.

Before opening a manifest transfer, the [journal](../crates/sync-runtime/src/application/blocks/manifest/journal.rs)
stores each parent separately in [SQLite](../crates/sync-native/src/store/schema.sql)
or [Dexie](../apps/obsidian-plugin/src/adapters/dexie-store/database.ts).
Each part is limited to 384 KiB. The plan records the encoded indexes,
reuse decisions, sorted child IDs, kinds, lengths, creation intent and new
page counts. The last write binds the plan checksums to the vault, transfer,
root, sealed metadata and sending attempt. Replacing or clearing the pending
mutation retires its parts in the same transaction. A failed preparation
restores the local edit before any upload request.

The [uploader](../crates/sync-runtime/src/application/blocks/manifest/transfer.rs)
declares children in batches of 256 before the first object PUT. It can
replay those batches exactly and checks the returned missing IDs. A shared
block has a single creator across pages. Before each serial PUT, a conditional
cursor write records the object, parent, kind, length, ciphertext digest and
expected remaining count. On restart only the last attempt can be uncertain.
Check its parent-scoped status and the transfer's missing count before
skipping confirmed work or retrying. Leave unresolved writes pending.
Retry ciphertext stays in the evictable memory cache.

### History

Keep the [`before_v3` capture reason](../apps/api/src/server/engine/domain/replication/history-policy.ts)
internal. Display it as **Auto** in history lists and previews.
Read each version in its own content format, including after a restore
and another conversion. Keep v3 restore separate from preview and never
submit a v3 version through a v2 restore request.

For [one version of a live file](sync-runtime.md#restoring-one-version),
restore the historical path only when it is free or still belongs to the
same file. Label a deletion explicitly and confirm that restoring it
will delete the current file on synced devices. Apply the accepted
revision through ordinary pull, including the normal checks for local edits.

In the deleted files dialog, the selected revision identifies a deletion.
Authenticate that deletion and restore the latest retained file contents
under the name shown in the dialog. A stale selection must never roll
back a newer live file or a later deletion.

## 7. Quota and accounting

At cutover, remove the per-file cap for every vault on every plan.
Set `policy.maxFileSizeBytes` to zero in `hello_ack` and `policy_updated`,
including after plan changes. Ignore the legacy column for reservations
and commits. Keep the logical length encrypted. Continue to enforce vault
quota, metadata capacity and the [format bounds](../crates/sync-content/src/v3.rs).
Distinguish these failures from the v2 `file_too_large` policy and from a
device deferring a [local read](#obsidian-snapshots).

On a v3 connection, [schedule a push](../crates/sync-runtime/src/push/blocked.rs)
even if size warnings are the only work. The [queue](../crates/sync-runtime/src/application/blocks/queue/push.rs)
pages through edits blocked by `file_too_large`, including old warnings
that predate reason codes. Recheck the source under lock. Clear the warning
only when the verified replacement or acknowledgement is durable. Preserve
path restrictions, other deferrals, local changes and the original edit base.

Use the logical length from encrypted revision metadata for progress,
disk reservation and final verification. Count repeated blocks each time.
Keep unknown v2 lengths unknown. Show remaining vault capacity as
`max(0, limit − usage)` for finite quotas. Budget local cache space separately.

## 8. Server recovery and cleanup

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

## 9. Download and recovery

The [download pipeline](sync-runtime.md#download) verifies one occurrence
at a time. The CLI uses an unnamed temporary file outside the vault and
[checks available space](../crates/sync-native/src/vault/volume.rs) on
Unix and Windows. The [disk ledger](../crates/sync-resources/src/disk.rs)
accounts for simultaneous transfers across volumes. Validate Windows and
mounted directories on real hosts in V09.

Obsidian has no reliable vault free-space query in the adapter contract.
Keep the [bounded buffer](../crates/sync-runtime/src/application/blocks/manifest/stage.rs)
until [device checks](#11-plugin-only-mobile-support) qualify a private
streaming writer. Qualify conditional binary replacement separately.

### Interruption and installation

For a new CLI manifest file, [copy the verified stage](../crates/sync-native/src/vault/staging.rs)
under the reserved `.synch/downloads-v1/cli` directory on the target
volume. Recheck length and hash before a no-clobber move. The CLI keeps
a [receipt](../crates/sync-native/src/vault/staging/recovery.rs) in the replica
state directory outside the vault. Recovery checks the reserved path, file
identity and full digest or last verified prefix. A partial copy also needs a
creation timestamp. Leave unknown, replaced or unverified files untouched.

On Obsidian, [verify the live result](sync-runtime.md#download) after
publication and on retry. A copy error can leave a complete file, a prefix
or a later save. Only a matching digest finishes the journal. A remote
rename or deletion keeps the captured original in vault trash.

For v3 the local entry is the journal. A known v3 remote revision ahead of
the installed base marks an unfinished operation. [SQLite](../crates/sync-native/src/store/schema.sql)
and [Dexie](../apps/obsidian-plugin/src/adapters/dexie-store/database.ts)
index those entries. A full [pull](../crates/sync-runtime/src/application/blocks/queue/pull.rs)
reads the index in batches of 100. After the last incremental page, request
only the missing IDs against the same snapshot. An absent ID or an older
revision cannot clear an intent. Keep the checkpoint before the first
unresolved sequence and retry older work even at an unchanged cursor.

When a newer authenticated head supersedes an intent, save a retry marker
before settling the old revision. [Recovery](../crates/sync-runtime/src/application/blocks/queue/changes/recovery.rs)
checks ownership, paths and live digests under the resource budget. An
unchanged source can retry against the new head. Finish a verified move
or publication once and adopt a matching conflict copy in the same entry
transaction. A locally renamed file may need its verified original back
from trash before applying the new edit. Restore it only into a vacant
name. Leave a partial destination, an external save or a changed capture
untouched. Clear the marker after the new head is applied.

The [CLI](../crates/sync-native/src/vault/conditional.rs) retains completed
captures at `.trash/synch-<entry-id>-<revision>` until manual cleanup.
A writer with an open handle can still save there after a move. Inspect
these files after sync finishes before emptying trash. A missing capture
cannot prove completion of an interrupted move. Test open handles and scans
between publication and the entry transaction on actual devices in V09.

An expired read lease discards the private stage. Restart the transfer with
a fresh lease. [Resuming a verified prefix](sync-download-resume.md) remains
separate work.

## 10. Scaling metadata independently of bytes

Start the watcher before traversal and persist incoming events. Index entry
ID, normalized path, local stat, scan generation and pending work in Dexie
or SQLite. Process at most 500 handles per plugin batch and release each
batch. Walk Obsidian's existing folder tree directly. A hidden folder's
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

A million 1 MB files need a million direct blocks before history. A thousand
1 GB files at a 4 MiB mean need roughly 239,000 blocks plus manifests and any
pages. Model item count, version churn and retained bytes independently.

### Per-vault database capacity

Confirm the operating margin for publication and cleanup under production load. A 1 TB
payload target assumes a file count and history workload that fit the vault database.

### Manifest history cost

For 4,096 distinct blocks in four full pages, replacing one page adds
1,028 edges. Budget for 4,100 if [page boundaries shift](sync-block-reuse.md#manifest-history-cost)
and no pages match. For a 100 GiB file with 25,600 distinct 4 MiB blocks,
the same worst case adds 25,625 edges and needs 101 declaration requests.
Include this cost in capacity checks for retained history.

Inline history still needs a separate budget. One retained edit per
[five-minute bucket](../apps/api/src/server/engine/domain/replication/history-policy.ts)
for 365 days gives 105,120 manifests with 256 edges each, or 26.9 million
edges. With 255 shared 4 MiB blocks, a new 4 KiB tail per edit and assumed
14 KiB encrypted manifests, stored objects occupy about 3.01 GB.

## 11. Plugin-only mobile support

Apply the same partition rule and block format on every device. A root
block can reach 8 MiB. The plugin prices each whole-file operation,
including [download](sync-runtime.md#download), edit detection, upload,
rename and deletion. When the estimated peak exceeds the idle allowance,
the operation [runs alone](sync-runtime.md#exclusive-admission). Follow the [shared plugin checks](sync-mobile.md)
and [operation matrix](sync-runtime.md#host-capabilities)
without requiring a companion service or native extension. Test large
[streaming downloads](sync-runtime.md#download) independently of upload
and replacement limits. No local chunker is needed to read v3.

The [Obsidian API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
offers `appendBinary` since 1.12.3. Verify that appending and installing
avoid whole-file buffering on the device, including in the native bridge.
Test disk exhaustion, path collisions, background termination and restart.
Do not enable a write path until these checks pass.

Continue syncing notes and other eligible files. Keep deferred operations
pending and distinguish unsupported operations from insufficient space.
Show status and any known size without creating placeholders or rewriting
links. Never infer a deletion from a file that was never installed.
Never interpret an unreadable local file as absent. Preserve both paths on
an unresolved rename and retry when capabilities, revision or intent change.

## 12. Implementation and rollout

Persist the deployment's v3 status so offline scans and edits can select
the [correct admission policy](sync-runtime.md#byte-accounting) before
the next connection. When enabling a release that supports both server
versions, test offline creation followed by another save or deletion
before reconnecting to both v2 and v3 servers.

### Self-hosted upgrade grace period

**Required before v3 launch.** Implement and test the grace period in the
plugin and CLI. Publish the minimum v3 server version, upgrade instructions
and the end date of the multi-month grace period.

| Deployment | Clients released during the grace period | Clients released after the grace period |
| --- | --- | --- |
| Synch Managed | Require v3 at launch | Require v3 |
| Self-hosted server running v3 | Require v3 immediately and clear any upgrade notice | Require v3 |
| Supported self-hosted v2 server | Continue v2 reads and writes with an upgrade notice | Pause sync with `server_update_required` and preserve local edits |

For eligible v2 servers, show a persistent, non-blocking notice in
sync settings and a warning in the CLI. Include the required server
version, deadline and upgrade instructions. Make clear that sync still
works and that all devices will need v3 clients once the server upgrades.

Persist each deployment's v3 cutover across restarts. Disable the v2
minimum for that deployment on every subsequent connection, even during
the grace period.

### Rollout sequence

1. **Verify the plugin and CLI end to end.** Once v3 is feature complete,
   run [V09 on real devices](sync-runtime.md#validation) before release
   and before changing production defaults. Test both protocols and the
   transition to v3. Initialize both durable cursors from the last safe
   checkpoint. Exercise paged reconciliation, interruption, moves,
   reinclusion and pending v2 work on CLI, desktop and mobile. Verify
   vault boundaries and symlink handling on both clients, open-file identity
   on the CLI, and snapshot checks and events on both Obsidian platforms.
2. **Coordinate the releases.** Make compatible clients available before
   enforcing the [release minimums](#release-checks-during-sync). Keep
   edits pending if no compatible protocol is available.
3. **Switch the entire deployment.** Stop admitting v2 writes and drain
   admitted coordinator operations. Prevent old server
   instances from publishing revisions or running legacy GC against v3
   data. Enforce the release checks,
   revalidate or close existing sockets and enable only the
   [v3 write paths](#v3-write-paths). Recheck queued requests before serving them.
4. **End the grace period.** Release clients that enforce the v3 API
   minimum for all deployments. Remove the temporary v2 sync path and
   retain [v2 reads and journal recovery](#legacy-compatibility).

The same cutover applies to a self-hosted installation upgrading directly
from v2. It requires no vault activation job or change to vault creation.
A storage PUT may finish after its coordinator operation. Reject publication
of any staged v2 upload after cutover, even from a previously open session.
Keep outstanding reservations protected and charged until safe cleanup.
Compare sync failures, stuck edits and conflicts with the pre-launch baseline.

### Upgrading a device with pending work

On the first v3 connection after server cutover, reconcile pending v2
work before sending new writes for that entry. This also applies to
devices that were offline at cutover. Never dispatch a saved v2 request.
Authenticate existing records, preserve the original edit base and
recheck local changes under lock. Persist the replacement plan or
confirmed outcome before retiring the old record.

[Local recovery](../crates/sync-runtime/src/recovery/journal.rs) runs
before a normal scan or transfer. If an excluded path prevents recovery,
keep the entire entry pending, even if its other name is included.
A read-only replica cannot run recovery. It requires a normal sync first
when the store still has write journals.

| Pending v2 work | Action |
| --- | --- |
| Interrupted install or merge | Recover the original operation first. Preserve both versions if recovery cannot safely finish. |
| Local content change known to be uncommitted | [Verify the current bytes](../crates/sync-runtime/src/application/blocks/queue/upgrade.rs) even if the saved size is missing. Queue a v3 upload and leave unused v2 staging to server cleanup. |
| Unsent rename or deletion | Check both names. Reuse the whole root only for a rename with matching length and digest. Seal a deletion against the original server path. |
| Explicit restore selected from v2 history | Verify the current base and the exact retained source under the [v3 commit rules](#v3-write-paths). The v2 client did not persist restore requests in the edit queue. |
| Blocked solely by `file_too_large` | [Recheck the current edit](#7-quota-and-accounting). Preserve unrelated blocks and exclusions. |
| Commit may have reached the server | Resolve its outcome before replacing the mutation or uploading bytes. Keep unresolved work pending. |

Treat an unknown send state as a possible commit. The
[v2 server](../apps/api/src/server/engine/application/entries/commit-replay.ts)
remembers only the latest mutation per entry. [v2 restores](../apps/api/src/server/engine/application/entries/restore.ts)
have no client mutation ID. A missing v3 receipt cannot prove that a v2
commit failed. Compare authenticated remote state with the original
base and intended change. Apply a confirmed acknowledgement once and
preserve newer edits. Never replay an ambiguous restore automatically
or submit a v2 mutation to probe its status. If a source or key is
unavailable, retain the work and continue with independent entries.

### Legacy compatibility

During the grace period, keep the v2 HTTP transfer client, legacy upload
preparation, retry and repair dispatch, and v2 file size admission
available only for eligible self-hosted v2 sessions.
Keep the code needed to read and reconcile old journals. The v3 server
retains legacy accounting, staging cleanup and GC without accepting new
v2 writes.

Retain access to the vault key for [v2 reads](#legacy-reads), history
and recovery. Continue authenticating legacy metadata. Keep encrypted
merge caches and journals readable. Never upload local recovery ciphertext.

### Later transport improvements

The first release uses individual HTTP transfers and sequential manifest
uploads with page reuse. Later proposals cover [client batching](sync-batching.md),
[CLI local block reuse and selective reads](sync-block-reuse.md#local-block-reuse)
and [resuming manifest downloads](sync-download-resume.md).

Evaluate [adaptive scheduling](sync-runtime.md#phase-3-tune-from-measurements)
after validating the fixed policy. Keep the same cuts, IDs and retry rules
at every network speed.

## 13. Validation and limits

### Encoding vectors

Use the [partition inputs and expected cuts](../crates/sync-content/tests/partition.rs),
[packed page digest](../packages/sync-runtime/tests/fixtures/v3.json)
and [Wasm compatibility tests](../packages/sync-runtime/tests/compatibility/v3.test.ts)
when validating the integrated writers on devices.

### Implementation checks

The following checks belong to the implementation PR. Use synthetic
metadata, bounded fixtures and simulated storage responses on Cloudflare
and Node. A physical 1 TB test vault is unnecessary.

- Measure upgrade time on populated vaults before deployment. Verify that
  active, idle and new vaults accept only v3 writes across restarts,
  including a pre-launch vault first opened after cutover.
- Test the [release minimums](#release-checks-during-sync) with the published
  plugin, CLI and server builds and their predecessors. Include unidentified
  clients, reconnects, open sessions and Durable Object wake. Verify that
  blocked clients preserve local edits.
- Upgrade the plugin and CLI first against a self-hosted v2 server.
  Verify that the notice appears and edits still sync in both directions.
  Upgrade the server during the grace period and verify the notice clears,
  pending work survives and v2 stays disabled across reconnects and restarts.
  Test a reported downgrade, missing and malformed API versions, and a
  Managed URL. None may enable v2.
- Connect clients that enforce the final API minimum to a self-hosted v2
  server. Verify that sync pauses with upgrade instructions, local edits
  survive and sync resumes after the server upgrade.
- Verify that a failed drain keeps v3 closed. Cut over with a v2 storage
  PUT in flight and finish it late. Reject new legacy PUTs and staging.
  Submit a staged blob, rename, delete, single restore and batch restore
  using legacy messages. Reject queued v2 writes without changing
  entries, history, receipts or cursors. Verify outstanding reservations remain charged until safe
  cleanup. Force a v3 upload failure and assert zero v2 retries.
- Verify that the old blob route serves neither GET nor PUT after cutover.
  Download current and retained `whole` revisions through the v3 object GET
  on the plugin and CLI. Verify the original storage key, ciphertext and
  decoded contents. Interrupt a large legacy download and verify cleanup
  of unverified output and a fresh GET from byte zero. Verify no retry
  uses the old route.
- Re-enable sync on the plugin after recovery. Verify v2 writes stay
  blocked and local edits survive.
- Upgrade offline devices with each [pending state](#upgrading-a-device-with-pending-work).
  Interrupt recovery before and after each durable change. Include a lost
  v2 reply followed by another edit, an ambiguous restore and an evicted
  retry cache. Verify no duplicate revisions, lost edits or premature
  checkpoint advances. Replay old encrypted journals with v2 server writes
  disabled.
- Read, rename and restore a `whole` revision without uploading content.
  Check that the root ID and ciphertext stay unchanged and the new revision
  authenticates the reference. Edit it to produce a `block` or `manifest`
  and verify the original remains readable through `before_v3` history.
- Exercise every plan before and after cutover. Check initial and updated
  policies, reconnects and a plan change. Allow files above former caps
  within quota. Requeue only size-blocked edits. Check quota and format
  failures separately.
- Compare Wasm and CLI uploads of the same bytes against the same base.
  Include a multi-cut file under 8 MiB and a larger attachment that fits
  the plugin budget. Compare cuts, digests, root kind and reuse decisions.
  Exercise paged manifests with synthetic records in Wasm and verify
  ineligible local files stay pending without a read. Verify eligible
  oversized snapshots run alone and ordinary scheduling resumes afterwards.
- Interrupt real uploads during verification, cancellation and commit.
  Check that a concurrent save survives restart and a lost response.
  Exercise expiry with outstanding storage I/O.
- Edit `A B C D` to `A X C D` without shifting cuts. Upload only X and the
  new manifest. On a peer with the older file installed, fetch all four
  blocks for a fresh download. Terminate the client after two blocks.
  Verify a fresh lease and download from the first block after restart,
  cleanup of partial data and preservation of a concurrent local edit.
  Repeat with a historical revision that expires before restart. Verify
  no installation or premature applied cursor advance. Interrupt installation
  separately and recover from the journal.
- Exercise direct uploads and downloads from the plugin and CLI with
  empty files, small notes, 8 MiB blocks and large legacy downloads.
  Verify that clients skip the upload body for reused blocks and make
  no lease requests for direct reads.
- Round-trip `contentRef` through upload, journal replay, history and
  restore. Exercise `block → manifest → block` with preserved and changed
  cuts. Check that reused objects require no storage PUT.
- Edit one block in a two-page manifest on native Rust and Wasm. Retry
  with stable IDs, read both revisions, delete one and read the other.
  Swap page-to-block edges in server responses while preserving their
  union and verify that installation fails.
- Test an unsupported key version in a revision and a saved transfer.
  Preserve local files and pending changes. Keep the cursor before the
  unresolved revision and check that unrelated entries still sync.

Include the [runtime validation cases](sync-runtime.md#validation) in
client release checks, including verification reads and pending attachments.

Production v3 and R2 integration remain untested. The Plus vault quota
remains 5 GB. A 1 TB vault requires a
larger quota or self-hosting. Budget separately for history, metadata,
reservations and installation space.

See [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md).
