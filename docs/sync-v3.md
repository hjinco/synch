# Synch v3 sync design

**Proposal · Updated 2026-12-16** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.
**Synch Managed switches to v3 at launch. Self-hosted servers switch when
their operators upgrade.** For several months after launch, the plugin and
CLI keep syncing with supported self-hosted v2 servers and
[prompt users to upgrade](#self-hosted-upgrade-grace-period).

Each deployment switches all its vaults together, including idle vaults
and vaults that have never synced. After cutover, only v3 clients can sync.
They read existing v2 files and history [in place](#download-by-root-kind)
and write every new or edited file in the same v3 block format.
Partition plaintext with FastCDC 2020 using fixed 1/4/8 MiB minimum, target
and maximum sizes. Reference the block directly when there is one cut.
For two or more occurrences, reference a manifest that orders the blocks.

| Root kind | When to use it | How to read it |
| --- | --- | --- |
| `block` | One block, including an authenticated zero-length block for an empty file | Decrypt the block as the file |
| `manifest` | Two or more block occurrences | Read Manifest v1, any index pages and the blocks in order |
| `whole` | Existing v2 ciphertext, read-only | Decode the original v2 ciphertext |

Count block occurrences before deduplication.

```text
1 occurrence       block
2–256              manifest → blocks
257–1,048,576      manifest → pages → blocks
```

At cutover, all plans drop the per-file size limit. Vault quotas and
format bounds still apply. A 1 TB vault is a design target. Bound active
buffers independently of file size and bound work per change independently
of vault size. Validate with representative files, synthetic metadata and
accounting models.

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

## 2. Engine contract

Rust owns ordering, conflicts and retries. The shared engine uses one v3
writer for planning, encryption, transfer and commit. It takes a stable
source for uploads and verifies reads with the decoder for each root kind
before installation.

```text
plan = mutation.prepare(edit, previous, hostCapabilities, vaultPolicy)
ready = content.stage(source, plan, budget, cancel)
entries.commit(plan.mutation, ready.ref, ready.proof)

install = recovery.begin(path, expectedLocal, remoteRevision)
verified = content.readVerified(remote.ref, remote.hash, install, budget, cancel)
install.publishIfUnchanged(verified)
```

- Represent a content reference as `WholeV2(blobId)`, `Block(blockId)`
  or `Manifest(manifestId)`. A tombstone has no content reference.
- Journal the operation ID, source identity, base revision, local key versions
  and partition version before scanning. Pin the resulting content reference,
  length, digest and any manifest version before sealing revision metadata.
  Journal the page IDs, reuse decisions and declaration batches by parent.
  Resume with the same cuts, edges and object IDs.
- Renames and authorized restores preserve the root and rebind metadata.
  Recompute cuts on edits, merges and conflict copies. Growing or shrinking
  a file can change the root kind in an ordinary edit. Preserve the entry
  ID across these changes and retain older versions until GC.
  Existing v2 files migrate on edit without a vault-wide rewrite.
  Reading and scanning never trigger migration.
- A source exposes bounded sequential reads and identity checks.
  Only a ready result permits commit. Distinguish source
  changes, retry deadlines, cancellation, quota, space and unsupported hosts.
  Ignore stale completions for a different operation, content reference
  or key version.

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

## 3. Content and encryption

### Root selection and block reuse

Count occurrences before deduplication. A sequence `A A` needs a manifest
with two ordered records even though it has one distinct child. Each revision
is independently readable.

```text
revision 1    Block(A)
revision 2    Manifest(M2) -> A B
revision 3    Block(B)
```

If appending data preserves the cut after A, upload only B and M2. If the
file then shrinks to exactly B, publish B directly without a storage PUT.
Neither transition moves or re-encrypts a reused block. Appending to a
short note usually changes the last block. For example, a 10 KiB note
cannot become the first block of a longer sequence because every nonfinal
block must be at least 1 MiB. Recompute cuts before matching bytes.

For a block root, index the previous block from its authenticated revision.
For a manifest root, index the verified block records. Match plaintext
length and SHA-256 at any position. Restrict reuse to verified blocks in
the same vault, entry and content key version. A conflict copy with a new
entry ID needs fresh blocks and pages. Spill large indexes to disk. The
FastCDC gear hash has no role in identity.

```text
revision 7    M7 -> A B C D
revision 8    M8 -> A X C D
```

The writer uploads X and M8. A peer downloading revision 8 fetches
A, X, C and D under the manifest lease, even if revision 7 is installed.
If history retains M7, it protects B.
An insertion can shift offsets and affect neighboring cuts.

### FastCDC 2020

Native Rust and Wasm use the same v3 partition rule (v1). The reference is
[`fastcdc` 5.0.0, `v2020::FastCDC::with_level_and_seed`](https://docs.rs/fastcdc/5.0.0/fastcdc/v2020/struct.FastCDC.html#method.with_level_and_seed).
Pin the reference Gear tables and masks using normalization Level1 and seed
zero. Set the minimum to 1,048,576 bytes, the target to 4,194,304 bytes
and the maximum to 8,388,608 bytes. Actual means depend on input.

1. Feed plaintext fragments into one reusable 8 MiB window. Fill it or
   confirm EOF before cutting. A short read alone does not establish EOF.
2. Emit the first reference cut, retain the suffix and refill. At EOF drain
   every remaining cut. Only the last block may be shorter than 1 MiB.
   The chunker emits no empty cuts. Never flush after a failed read.
3. If the first cut leaves a suffix or another byte follows, build a manifest.
   If the first cut fills the 8 MiB window, probe for EOF and retain any
   byte read for the next window. If the first cut ends at EOF, use that
   block as the root. Only verified empty input gets a zero-length block.
4. Resume from a committed block boundary after revalidating the source.
   Discard speculative read-ahead and restart the hash at that boundary.
   Require identical results across host read sizes, native Rust and Wasm.

Changing cuts requires a new partition version and a compatibility rollout
before any writer uses it. A library update must preserve the v1 vectors.
Readers reconstruct files from authenticated lengths and IDs without running
FastCDC. Defer unknown versions without touching the existing local file.
Keep the rules out of vault settings, per-file parameters and handshakes.

### Manifest

Authenticate manifest version, vault, root ID, content key version, total length,
block count and whole-file SHA-256. Each ordered record carries an immutable
block ID, plaintext length and SHA-256. Inline up to 256 records. Otherwise
store up to 1,024 records per page and include page ID, first ordinal, first byte
offset, count and digest in the root. Cap each root and page at 128 KiB,
with at most 1,024 pages and 1,048,576 occurrences. Use compact binary
records with 16-byte IDs and 32-byte digests. A full page with 4-byte
lengths takes 52 KiB before framing. The root index with 8-byte ordinals
and offsets and 4-byte counts takes at most 68 KiB before framing.
This covers a 1 TiB file even at the minimum cut size. HTTP declaration
batches remain independent and contain at most 256 distinct object IDs.

These are client decoding bounds for the initial manifest format. Use a
versioned, deeper page tree before exceeding them. Never truncate a file.
Validate page coverage, ordering, safe integer arithmetic and lengths before
allocation. For N block records and logical length L, check
`N ≥ 2` and `ceil(L/max) ≤ N ≤ ceil(L/min)`. Each block must contain
1 byte to 8 MiB. Only the last block may be shorter than 1 MiB.
Require zero pages for N ≤ 256 and `ceil(N/1024)` thereafter. Fill each
nonfinal page completely.

Repeated block IDs must agree on length and digest across all pages.
Verify each occurrence, the sum of plaintext lengths and the whole-file
digest. Compare direct child sets **per parent** against server membership.
For an inline root compare distinct block IDs. For a paged root compare
page IDs, then compare each page's distinct block IDs independently.
Reject missing, extra or misplaced edges even if the union matches.
Use a disk-backed index when necessary.

### Page format and compatibility

Manifest v1 separates a page's ordered block records from its placement
in a file. From the first v3 release, [reuse verified pages](sync-block-reuse.md#page-reuse)
when their ordered records match. Create fresh pages otherwise. Use distinct
page IDs within a manifest. Persist those IDs for retries of the same upload.
Renames and restores keep the referenced root and its pages intact.

| Encrypted object | Authenticated data inside the object |
| --- | --- |
| Page | Page format version and ordered block records, including repetitions |
| Manifest root | Ordered descriptors `(pageId, firstBlockOrdinal, firstByteOffset, recordCount, pageDigest)` |

Encode the page plaintext as deterministic CBOR `[1, packedRecords]`.
The second element is one byte string of consecutive 52-byte records.
Each record contains a 16-byte block ID in UUID byte order, a 4-byte
unsigned big-endian plaintext length and the 32-byte plaintext SHA-256.
Compute `pageDigest` over the entire encoded page plaintext using SHA-256.
Keep it in the encrypted root. Generate random page IDs independently of the digest.

Each root authenticates the new order, offsets, counts and file digest.
Verify the root before following any descriptor. Start both ordinal and
byte offset at zero. Authenticate each page under its expected ID, verify
its digest and require exactly `recordCount × 52` packed bytes. Check
each descriptor against the running ordinal and offset, then advance by
the record count and sum of block lengths. Reject gaps, overlaps, duplicate
page IDs and inconsistent totals. Apply the final-block and final-page
rules at the new position even when the page was valid in an earlier revision.

### E2EE

Keep v2 vectors unchanged. Derive separate keys by role, key version and immutable
object ID using [HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869).
Use [AES-256-GCM](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams)
with a unique 96-bit nonce per encryption under each key and a 128-bit tag.
Only retry identical ciphertext under the same ID.

| Payload | Authenticated context |
| --- | --- |
| Block | Format, role, vault, content key version, block ID, length and frame index zero |
| Manifest | Format, role, vault, content key version, root ID |
| Page | Format, role, vault, content key version, page ID |
| Revision | Format, role, vault, entry, revision, operation, metadata key version, root kind and root ID |

Use the same header, key derivation, role and authenticated context for
every block. Keep the revision's root kind, parent ID and position out
of the block context so references can change without changing ciphertext.

Derive the page key with the distinct `page` role and immutable page ID.
Exclude the parent root ID, ordinal and byte offset from page key derivation,
additional authenticated data (AAD) and page bytes. The authenticated root
binds these placement details to the page ID and digest. Reusing a page
performs no encryption. Never re-encrypt under an existing page ID.

Clients select the metadata key using the version in the envelope header
and authenticate that header with the revision. Every v3 revision binds
the entry to `rootKind` and `rootId`. Authenticate this pair before choosing
a decoder. Reject any mismatch with the advertised reference. Keep the
content key version, length and file digest inside the encrypted revision.

- `block` — Authenticate the block under the root ID and verify its length
  and SHA-256 against the revision, including for empty input.
- `manifest` — Verify the manifest's key version, total length and file
  digest against the revision. Authenticate each fetched ciphertext.
  Verify each block against its authenticated record.
- `whole` — Use the legacy decoder. Original v2 revisions retain their
  existing authentication rules and may lack length or digest.

A tombstone has a null content reference, content key version, length and digest.

On rename or restore, seal the revision under the current metadata key
while preserving the original content key version. For a legacy `whole`
root preserve any unknown length or digest as unknown. Only `whole`
allows such omissions on a live revision. Keep old keys available
to authorized readers while current files, history or recovery need them.
When editing under a new content key, encrypt all blocks and pages with fresh IDs.
A password change that only rewraps the same key does not require new cuts
or ciphertext. Defer operations on missing keys. Reject mismatched versions
or failed authentication before publishing or installing the file.

Check key compatibility on the client during reuse and resume. The metadata
envelope header can reveal its key version. Keep the content key version
out of transfer fields. Sizes, timing, opaque IDs, root kinds and reuse remain
visible. Hierarchical membership reveals which distinct blocks are grouped
on each page and which revisions share those groups. Keep record order,
offsets and repetitions inside the encrypted objects. Timing may reveal
some order. Paths and plaintext digests stay encrypted.
Vault keys stay on devices.

Specify [deterministic CBOR](https://www.rfc-editor.org/rfc/rfc8949#section-4.2.1)
for contexts, manifests and pages. Freeze field order, byte representation, key
derivation inputs and negative vectors across Rust and Wasm before security review.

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

Reserve `4 × maximum block size + 4 MiB` per block, initially 36 MiB
regardless of root kind. Include the reusable 8 MiB window and EOF probe.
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

Before dispatching any sync work, select the protocol from the deployment
type and the server's `hello_ack.apiVersion`. During the
[grace period](#self-hosted-upgrade-grace-period), use the first production
v3 API version as the threshold for v3 writes. Defer raising the shared
[`MIN_SUPPORTED_API_VERSION`](../crates/sync-runtime/src/realtime/version.rs)
to that version until the grace period ends.

Record offline edits locally and [reconcile pending v2 work](#upgrading-a-device-with-pending-work)
before the first v3 writes. Never retry a failed v3 operation using v2.

### Legacy operations at cutover

At cutover, enforce these rules at both the transport and coordinator
boundaries.

| Legacy operation | Behavior after cutover |
| --- | --- |
| [`/blobs/{blobId}`](../apps/api/src/server/modules/sync/transfer/routes.ts) | Remove both GET and PUT. Disable new [internal staging](../apps/api/src/server/modules/sync/http/routes.ts) and use the v3 object GET for all downloads. |
| [`commit_mutations`](../apps/api/src/server/modules/sync/websocket/requests.ts) | Accept only the v3 schema, including for renames and deletes. Reject legacy `blobId` payloads before applying any item. |
| [`restore_entry_version` and `restore_entry_versions`](../apps/api/src/server/modules/sync/websocket/control-message-handler.ts) | Reject both legacy messages. Send restores through v3 `commit_mutations` with a mutation ID and source version ID per restore. |

### Upload by root kind

Journal `transferId` before the first request. Keep the upload fields,
ciphertext checksum and IDs stable across retries.

**Block root.** Send the encrypted block, including the envelope for empty
input, with `PUT /transfers/{t}`. For a verified reusable block, set
`reuseRoot = true` and omit the body. On `sealed`, send `commit_mutations`
immediately.

**Manifest root.** Scan the source for distinct IDs, declaration order,
exact root size and file digest. Open the transfer with a bodyless PUT
and follow the [declaration journal](#client-declaration-journal).

During a second sequential pass, check source identity, block lengths and
hashes against the plan. Upload only missing blocks before their new pages.
Include the declaring `pageId` for paged blocks. Upload the manifest last
and call `POST /transfers/{t}/seal`. Revalidate the source before commit.
Cancel the unpublished plan if the source changes.

### Upload retry and commit

If the block PUT response is lost, query the transfer by ID. Commit a
sealed transfer directly. For an open transfer, let the server reconcile
outstanding writes. Resend the original PUT with identical ciphertext
only if the block is still missing. If an authorized lookup confirms
no transfer and the journal shows no commit was sent, retry the original PUT.
A generic 404 or an access error cannot establish absence. If the commit
response is lost, replay the original mutation for receipt lookup.

Persist block offsets, lengths and hashes incrementally. Keep unacknowledged
ciphertext in a bounded cache. Resolve lost responses from server state first.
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

Send up to 100 mutations per WebSocket `commit_mutations` request.
Journal a stable mutation ID and the exact [v3 mutation](../apps/api/src/server/engine/domain/replication/v3-mutation.ts)
for each item. Include `versionId` on restores, including tombstones.
Retry with the same encrypted metadata and content reference. Preserve
newer local edits on late acknowledgements.

After the 24-hour receipt window, fetch the current revision and reconcile
with the journal before retrying. An absent receipt cannot prove failure.
Never rebase an ambiguous restore automatically.

### Download by root kind

[Authenticate the revision](#e2ee) before selecting the decoder. Plan disk
space from its file length when known. A manifest's size cannot predict the
assembled file size.

For `GET /roots/{r}/objects/{id}`, set `r` to the revision's `contentRef.rootId`.

- **Direct roots.** Request the root itself with the entry ID and revision.
  Omit `pageId` and lease requests. Use the [v2 decoder](#legacy-reads)
  for `whole` and the v3 block decoder for `block`.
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

### History and envelope limits

Expose the [`before_v3` capture reason](../apps/api/src/server/engine/domain/replication/history-policy.ts)
in plugin and CLI history. Decode each retained revision with its own
content format, including after a restore and another conversion.

Confirm the 4-byte header, 12-byte nonce and 16-byte tag with shared
crypto vectors before enabling v3. Only an empty file may produce a
32-byte block. Check the minimum cut size for every nonfinal occurrence.

## 7. Quota and accounting

At cutover, remove the per-file cap for every vault on every plan.
Set `policy.maxFileSizeBytes` to zero in `hello_ack` and `policy_updated`,
including after plan changes. Ignore the legacy column for reservations
and commits. Keep the logical length encrypted. Continue to enforce vault
quota, metadata capacity and the format bounds in section 3.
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

Use the plugin's [deployment check](../apps/obsidian-plugin/src/config.ts)
to identify self-hosted URLs and apply the same rules in the CLI.
For eligible v2 servers, show a persistent, non-blocking notice in
sync settings and a warning in the CLI. Include the required server
version, deadline and upgrade instructions. Make clear that sync still
works and that all devices will need v3 clients once the server upgrades.

Recheck the server on reconnect. Only a confirmed compatible v2 server
qualifies for v2 sync. A missing or invalid version, a failed connection
or a v3 error must never select v2. Remember each deployment's v3 cutover
across restarts and refuse a downgrade even during the grace period.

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

The partition v1 test vector starts with xorshift32 state `0x13579bdf`.
For each byte apply XOR shifts left 13, right 17 and left 5 in sequence
with 32-bit wrapping, then emit the high byte. Generate 24 MiB plus 37
bytes. The pinned reference produces the following block lengths in bytes.

```text
4764293 4645005 4296566 3580122 4960898 2830046 88931
```

Verify whole-input and 17,011-byte fragmented reads, restart after the
second cut and exact reconstruction. Prepending byte `0x42` increases
only the first length by one for this fixture. Other inputs may change
more cuts. Test all-zero input at 8 MiB and 8 MiB plus one byte, short
reads, a failed EOF probe and page-count overflow. Verify identical cuts
and root kinds across native and Wasm writers. These are correctness checks.
Measure memory and throughput on devices before launch.

For the [page encoding](#page-format-and-compatibility) test vector, repeat one record 1,024
times. Use block ID `00000000-0000-4000-8000-000000000001`, length
8,388,608 and the raw SHA-256 of that many zero bytes. The CBOR prefix is
`82 01 59 d0 00`. The 53,253-byte plaintext must have this `pageDigest`
regardless of parent or position.

```text
8d19a69deef8fae08cc62bd0f270b97a1cf2565ff5bba65a47257f1f6766a8f1
```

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
- Verify empty input produces a 32-byte authenticated block and deletion
  produces no root. Reject empty children and one-record manifests.
  Test 256 and 257 occurrences of one block across the inline and paged formats.
- Round-trip `contentRef` through upload, journal replay, history and
  restore. Change only `rootKind` while preserving `rootId`. Verify that
  clients reject a mismatch with the authenticated revision before decoding the root.
- Exercise `block → manifest → block` with a preserved cut and with a
  changed EOF cut. Verify unchanged blocks keep the same ID and ciphertext.
  Verify the same block vector as a root and a manifest child.
- Edit one block in a two-page manifest on native Rust and Wasm. Verify
  that only the changed page gets a fresh ID and unchanged blocks keep
  their IDs. Retry with stable IDs. Read both revisions, delete one and
  read the other.
- Reject swapped page bodies, altered descriptors, duplicate page IDs in
  one root, invalid coverage and missing or extra block edges. Test a
  short final page moved before a full page. Verify client checks on content key versions.
- Swap two page-to-block edges while preserving the union of blocks.
  Reject per-page membership mismatches.

Before release, verify empty files, the first cut and exact window boundary,
prefix insertions, repeated blocks, corruption, interrupted transfers,
concurrent edits, restore, quota and GC races. Verify that
clients reject mismatched revision and manifest key versions, never reuse
blocks or pages across content key changes and can restore old content
after rotation.
Test mobile download on a host without bounded local reads, with separate
cases for new and occupied paths. Measure peak RSS and note
latency under load on real devices. Production v3 and R2 integration remain
untested. The Plus vault quota remains 5 GB. A 1 TB vault requires a
larger quota or self-hosting. Budget separately for history, metadata,
reservations and installation space.

See [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md).
