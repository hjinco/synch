# Synch v3 remaining work

**Updated 2026-12-17** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.

Synch Managed switches all vaults to v3 at launch. Self-hosted servers
switch when their operators upgrade. During the [grace period](#self-hosted-upgrade-grace-period),
keep supported self-hosted v2 servers usable and prompt users to upgrade.

After cutover, read existing v2 files and history in place and write new
content in v3. Remove per-file plan limits while enforcing vault quotas
and format bounds. For the 1 TB target, bound active buffers independently
of file size and work per change independently of vault size.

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

Connect the [direct block operations](../crates/sync-runtime/src/application/blocks.rs)
and [content planner](../crates/sync-content/src/v3/plan.rs) to the plugin
and CLI sync queues. Use stable, bounded reads for edits, merges and conflict
copies. Preserve the entry ID across root
changes and give conflict copies new identities.

Journal the operation ID, source identity, base revision, key versions
and partition version before scanning. Persist the plan and declaration
batches before sending them. Ignore stale completions when the operation,
reference or key version changes. Keep source changes, retry deadlines,
cancellation, quota, space and unsupported hosts distinguishable.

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

Feed the [planner](../crates/sync-content/src/v3/plan.rs) verified records
from the previous revision. Persist its block and [page reuse](sync-block-reuse.md#page-reuse)
decisions across retries. Use the disk-backed indexes for large plans.
Resume at a committed block boundary only after revalidating the source.
Defer unknown format versions without touching the installed file.

During download, compare the [manifest](../crates/sync-content/src/v3/manifest.rs)
with server membership one parent at a time. Check the root's distinct
children and each page's distinct blocks independently. Reject misplaced
edges even when the union matches. Verify every occurrence and the assembled
length and SHA-256 against the authenticated revision.

### E2EE

For renames and restores, use the current metadata key and preserve the
original content key version. Keep unknown legacy lengths and digests
unknown. Retain old keys for current files, history and recovery. Defer
work when a required key is unavailable.

Recheck key compatibility on resume. After a content key change, use
fresh IDs for all newly encrypted blocks and pages. A password change
that only rewraps the key should leave ciphertext intact. Keep paths,
plaintext digests and content key versions out of transfer fields.
Review the [authenticated formats](../crates/sync-content/src/crypto/v3.rs)
and [compatibility vectors](#encoding-vectors) before launch.

## 4. Working memory

The current v2 upload estimate is plaintext plus three ciphertext lengths.
A 1 GB file can reserve roughly 4 GB. The proposed v3 limits cover active
buffers across scans, events, hashing, crypto, transport, installs and retries.

| Initial policy | Desktop and CLI | Mobile |
| --- | ---: | ---: |
| Shared budget | 160 MiB | 64 MiB |
| Reserved for notes and metadata | 24 MiB | 8 MiB |
| Concurrent large blocks across both directions | Start at 2, cap at 3 | 1 |
| Lookahead descriptors without bytes | 8 | 2 |

Extend the [36 MiB direct block reservation](../crates/sync-runtime/src/application/blocks.rs)
to manifest transfers. Include the reusable 8 MiB window and EOF probe.
Charge any extra read-ahead separately. For small notes, start with a
bounded read of up to 1 MiB plus one byte. At confirmed EOF up to the
minimum cut size, use the sole block directly. Reserve for the actual
buffer bound and acquire additional capacity before growing the window.
Three desktop slots reserve 108 MiB, leaving
28 MiB after the notes reserve. One mobile slot leaves 20 MiB after notes.
Apply this budget to every upload. Measure process RSS separately.

Acquire capacity before allocating or locking paths. Release buffers after
the final consumer. Reduce concurrency under pressure and defer work when
one block cannot fit. Avoid oversized exclusive admission. Prioritize notes
at the next slot while ensuring attachments progress. Apply bounds to v2 reads,
previews, merges, configuration and journal replay. Preserve both versions
when a merge cannot fit. Require enforceable bounds for unknown lengths.

Charge queued ciphertext, retry retention, transport copies and the Wasm
bridge against the same budget. Release plaintext and scratch buffers
after encryption. Reserve space for the outgoing request before filling
the queue.

### Legacy reads

The current v2 reader reserves three times the envelope size. A 90 MB
download already exceeds the desktop budget. Before enabling v3 writes,
provide a bounded desktop and CLI path for both current and historical v2
objects. Stream the existing envelope through an incremental GCM decoder
into private staging. Withhold all output from the vault, previews and
merges until the final tag and any available file digest verify. Discard
unauthenticated output on failure or interruption. Test the original v2
vectors, a corrupted final tag and recovery after a crash. A host lacking
this path may use the existing decoder only when the full operation fits.
Otherwise report an unsupported legacy read and keep syncing other files.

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

**Reusable block root.** When the planner selects a verified existing
block, use the bodyless `reuseRoot` request and commit once sealed.

**Manifest root.** During the first sequential pass, persist block offsets,
lengths, hashes, distinct IDs, declaration order, exact root size and file
digest. Journal `transferId` before opening the transfer with a bodyless PUT.
Follow the [declaration journal](#client-declaration-journal).

During a second sequential pass, check source identity, block lengths and
hashes against the plan. Upload only missing blocks before their new pages.
Include the declaring `pageId` for paged blocks. Upload the manifest last
and call `POST /transfers/{t}/seal`. Revalidate the source before commit.
Cancel the unpublished plan if the source changes.

### Upload retry and commit

Extend [direct upload recovery](../crates/sync-runtime/src/application/blocks/upload.rs)
to manifest transfers. Resolve uncertain PUTs from server state before
resending identical ciphertext. Bound the cache of unacknowledged bytes.

If ciphertext is lost, resolve any ambiguous commit before restarting an
unpublished plan with a new mutation ID and fresh IDs for newly encrypted
objects. Reuse verified, confirmed blocks in the new session and create
fresh pages for the replacement manifest.
If any block ID changes, rebuild its containing pages and the root before
sealing revision metadata. If only a page ID changes, rebuild the root.
Never change a declaration in place on retry.

Resume at the root with `parentId` omitted. Keep cursors per transfer and
parent. Follow the journal into unfinished new pages only. Skip confirmed
pages and deduplicate missing block PUTs across pages. Resolve an uncertain
page PUT before retrying it with identical bytes.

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
- **Manifests.** Acquire a device lease for the revision. Use it for the
  manifest, membership queries and descendants. Include `pageId` for paged
  block reads. Keep cursors per root and parent and verify each direct set.
  Renew before expiry and release on completion, failure or cancellation.

## 6. Client journal and history

### Client declaration journal

Sort distinct child IDs under each parent independently. Number batches
from zero with 256 children except for the final remainder. Submit all root
batches first, then new pages in ascending page ID order. For a block shared
by several new pages, assign creation to the lowest page ID. The other pages
can reference the same reservation before confirmation. A reused page has
no child declarations in this transfer.

Journal the exact IDs, kinds, lengths, creation intent and new page counts
for replay. Keep each status cursor scoped to its transfer and parent.
Use the returned missing IDs to resume after a lost response.

### History

Expose the [`before_v3` capture reason](../apps/api/src/server/engine/domain/replication/history-policy.ts)
in plugin and CLI history. Decode each retained revision with its own
content format, including after a restore and another conversion.

## 7. Quota and accounting

At cutover, remove the per-file cap for every vault on every plan.
Set `policy.maxFileSizeBytes` to zero in `hello_ack` and `policy_updated`,
including after plan changes. Ignore the legacy column for reservations
and commits. Keep the logical length encrypted. Continue to enforce vault
quota, metadata capacity and the [format bounds](../crates/sync-content/src/v3.rs).
Distinguish these failures from the v2 `file_too_large` policy.

On v3 connection, [recheck blocked edits](../crates/sync-runtime/src/push/blocked.rs)
under the entry lock. Replan still-current edits blocked only by
`file_too_large` from verified sources and clear their size warnings.
Preserve other deferrals, local changes and the original edit base.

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

Authenticate revision metadata, check bounds and free space, then write
verified bytes to a private temporary file excluded from sync. Verify every
block, complete length and file digest. Journal the operation, content
reference, paths, expected local and remote versions and recovery phase.
Keep plaintext out of the sync database and retry queue.

For a fresh manifest download, fetch every required block from the server.
Keep the device lease valid through verification. Process occurrences in
manifest order, hash the complete file and stage it privately. Never patch
the installed file in place. A reader needs neither FastCDC nor a persistent
block index.

### Interruption and installation

If a download ends before the complete file is verified, discard only
that attempt's partial data. Keep the pending work and the installed file
intact. Retry from the beginning with fresh authorization. A direct GET
gets a new server lease. For a manifest, release the old lease when possible,
acquire a new device lease and fetch the manifest and blocks from the start.
If the revision is no longer available, reconcile before retrying.
An individual failed block GET can still be retried during a live transfer
under its valid lease.

Integrate verified staging files with the [installation journal](../crates/sync-runtime/src/recovery/host/install.rs)
and [crash recovery](../crates/sync-runtime/src/recovery/host/replay.rs)
without loading the whole file. Recheck ownership, revision and local
edits under lock before publishing. Recover related renames together and
verify that replay preserves concurrent edits without duplicate conflict copies.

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
block can reach 8 MiB. Evaluate each operation independently for the
actual OS, Obsidian version and WebView. No companion service or native extension
is required. A device can download a new large file even when it cannot
upload or replace one.

| Operation | Required capability | If unavailable |
| --- | --- | --- |
| Download to a new path | Bounded staged writes and safe creation without overwriting another file | Show remote metadata and defer installation |
| Replace an installed file | Staging plus verification of local changes and safe conditional replacement | Keep the local copy and show a pending update |
| Upload a local file | Stable bounded reads for planning and transfer, or a proven whole-file memory bound | Keep the local edit pending |
| Delete an installed file | Verify the installed file is unchanged and still owned by this entry | Preserve it and flag the unresolved deletion |

**Download.** For a 1 GB file, verify the manifest and stream its
pages. Fetch and authenticate each required block in order. Update the
whole-file hash, append the verified bytes to a private staging file and
release the buffers. Never concatenate the blocks in memory. Check final
length and digest before installation under section 9. Reserve disk for the
complete file and any backup. Restart interrupted downloads under
[section 9](#interruption-and-installation). No local chunker is needed to read v3.

The [Obsidian API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
offers `appendBinary` since 1.12.3. Verify that appending and installing
avoid whole-file buffering on the device, including in the native bridge.
Test disk exhaustion, path collisions, background termination and restart.
Do not enable a write path until these checks pass.

**Upload.** FastCDC needs a stream of local plaintext before encryption.
`readBinary` returns a whole ArrayBuffer without an offset or length. A
prior stat cannot prevent growth. Splitting that buffer afterwards still
costs the full allocation. Test `getResourcePath` with streaming `fetch`
for bounded memory, repeatable reads and source identity on each supported
combination. Do not assume Range support or fall back to unbounded reads.
If the plugin cannot safely complete both passes for a manifest upload,
keep the edit pending and report the unsupported operation.

Continue syncing notes and other eligible files. Keep deferred operations
pending and distinguish unsupported operations from insufficient space.
Show status and any known size without creating placeholders or rewriting
links. Never infer a deletion from a file that was never installed.
Never interpret an unreadable local file as absent. Preserve both paths on
an unresolved rename and retry when capabilities, revision or intent change.

## 12. Implementation and rollout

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

1. **Verify the plugin and CLI end to end.** Test both protocols and the
   transition to v3. Initialize both durable cursors from the last safe
   checkpoint. Exercise paged reconciliation, interruption, moves,
   reinclusion and pending v2 work on CLI, desktop and mobile. Verify
   open-file identity, vault boundaries, symlink checks and Obsidian events
   with the new streaming paths.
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

| Pending v2 work | Action |
| --- | --- |
| Interrupted install or merge | Recover the original operation first. Preserve both versions if recovery cannot safely finish. |
| Local content change known to be uncommitted | Verify the live source and plan a fresh v3 mutation and transfer. Leave unused v2 staging to server cleanup. |
| Unsent rename, deletion or restore | Recheck the base and any restore source, then use the [v3 commit rules](#v3-write-paths). |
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

Retain [v2 reads](#legacy-reads), metadata authentication and old keys
for current files, history and recovery. Keep existing encrypted merge
caches and journals readable. Never upload local recovery ciphertext.

### Later transport improvements

The first release uses individual HTTP transfers and sequential manifest
uploads with page reuse. Later proposals cover [client batching](sync-batching.md),
[local block reuse and selective reads](sync-block-reuse.md#local-block-reuse),
[resuming manifest downloads](sync-download-resume.md) and
[mobile file selection](sync-mobile.md).

Defer adaptive concurrency to client scheduling. Keep the memory and
concurrency ceilings in section 4 and the same cuts, IDs and retry rules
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
- Trace both sequential passes of a manifest upload. Change the source
  between passes and verify the stale plan cannot publish. Check cancellation,
  a lost cancellation response and expiry with outstanding storage I/O.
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
- Exercise restore and GC races after key rotation. Check that new edits
  share no blocks or pages across content key versions and that older
  revisions remain readable.

Test mobile download on a host without bounded local reads, with separate
cases for new and occupied paths. Measure peak RSS and note
latency under load on real devices. Production v3 and R2 integration remain
untested. The Plus vault quota remains 5 GB. A 1 TB vault requires a
larger quota or self-hosting. Budget separately for history, metadata,
reservations and installation space.

See [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md).
