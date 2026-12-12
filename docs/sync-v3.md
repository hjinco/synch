# Synch v3 sync design

**Proposal · 2026-12-12** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.
The implementation at `73f309a9` still writes v2. This proposal supersedes the
layout and rollout choices in [the earlier storage proposal](sync-content-layout.md).

After activation, **every new or edited file uses v3**. File size determines
the layout before encryption. Both layouts use the same publication, history,
quota and garbage collection rules.

| Layout | Plaintext bytes | Root | Additional objects |
| --- | ---: | --- | --- |
| Single | 0–2,097,152 | Encrypted body | None |
| Chunked | 2,097,153 and above | Encrypted manifest | Encrypted blocks and optional index pages |
| Whole v2 | Existing revisions only | Original ciphertext | None |

A 1 TB vault is a design target. Bound active buffers independently of file
size and bound work per change independently of vault size. Validate with
representative files, synthetic metadata and accounting models.

Keep one sync database per vault, with no sharding. Existing v2 content
stays in place until edited. Protect the previous revision on the first
conversion. Mobile clients choose download, replacement and upload support
independently, using only capabilities available to an Obsidian plugin.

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

Rust owns ordering, conflicts and retries. The content layer converts a
stable source into a publishable reference and verifies reads before installation.

```text
plan = mutation.prepare(edit, previous, hostCapabilities, vaultPolicy)
ready = content.stage(source, plan, budget, cancel)
entries.commit(plan.mutation, ready.ref, ready.proof)

install = recovery.begin(path, expectedLocal, remoteRevision)
verified = content.readVerified(remote.ref, remote.hash, install, budget, cancel)
install.publishIfUnchanged(verified)
```

- Persist a typed reference, `WholeV2(blobId)`, `SingleV3(rootId)` or
  `ChunkedV3(rootId)`. A tombstone has no content. An empty file has a
  Single root and an authentication tag. A one-block manifest remains Chunked.
- Choose reuse, Single or Chunked before sealing revision metadata. Pin the
  operation ID, source identity, base revision, layout, root, key epochs,
  length and digest in the journal. Only Chunked needs a partition profile.
- Renames and authorized restores preserve the root and rebind metadata.
  Reevaluate size on edits, merges and conflict copies. Crossing the threshold
  creates a new root. Keep the entry ID and retain older versions until GC.
  Existing v2 files migrate on edit without a vault-wide rewrite.
  Reading, scanning and changing the vault default never trigger migration.
- A source exposes bounded sequential reads and identity checks. Random
  access is optional. Only a ready result permits commit. Distinguish source
  changes, retry deadlines, cancellation, quota, space and unsupported hosts.
  Ignore stale completions for a different operation, root, layout or epoch.

## 3. Content and encryption

A Single body needs no manifest, membership rows or chunker. Editing it
replaces the entire object. Each Chunked version is independently readable.

```text
revision 7    M7 -> A B C D
revision 8    M8 -> A X C D
```

Here the client uploads X and M8. If history retains M7, it protects B. An insertion
can shift offsets and affect neighboring cuts. Reuse matching blocks wherever
they occur in the same entry and key epoch. A full sequential local scan may
still be required.

### MinCDC Hash4

Freeze profile `mincdc-hash4-v1-2m-6m` against the
[reference implementation](https://github.com/orlp/mincdc/blob/638840e6809274e3e8e9916951d3c3ae4f3f5191/src/lib.rs#L63-L64).
The minimum is 2 MiB and the maximum is 6 MiB. The 4 MiB target mean depends
on the data. The Single threshold is an independent policy.

1. Fill up to the maximum or confirmed EOF. A short read alone does not
   establish EOF. Stop on zero remaining bytes. Emit any remaining bytes
   at or below the minimum as the final block.
2. For every candidate length i from the minimum through the filled length,
   read `x = u32_le(bytes[i-4..i])`. Cut at the first unsigned minimum of
   `(x * 0x915f77f5 + 0x34636463) mod 2^32`.
3. Keep the unread suffix for the next cut. Require identical results across
   input fragment sizes, platforms and SIMD implementations.

Select the implementation once per file with a Rust match. Assign a new
immutable profile ID to any algorithm or parameter change. First-time
Chunked writes use the vault default. Subsequent Chunked edits inherit the
authenticated prior profile. Default changes trigger no rescan or rewrite.
Resume with the pinned profile. Defer unsupported writes. Readers follow
authenticated lengths and IDs even for unfamiliar partition algorithms.

### Manifest

Index previous blocks by plaintext length and SHA-256, spilling large indexes
to disk. Restrict reuse to verified objects from the same entry and epoch.
The cut score has no role in identity.

Authenticate format, vault, root ID, epoch, profile and bounds, total length,
block count and whole-file SHA-256. Each ordered record carries an immutable
block ID, plaintext length and SHA-256. Inline up to 256 records. Otherwise
store 512 records per page and include page ID, first ordinal, first byte
offset, count and digest in the root. Cap each root and page at 128 KiB,
with at most 1,024 pages and 524,288 occurrences.

Check 64-bit sums, JS safe integers, lengths, page coverage and ordering
before allocation. Repeated block IDs are valid. Verify each occurrence
and hash the complete reconstructed byte stream. Compare the authenticated
list with the server's unordered membership counts.

### E2EE

Keep v2 vectors unchanged. Derive separate keys by role, epoch and immutable
object ID using [HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869).
Use [AES-256-GCM](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams)
with a unique 96-bit nonce per encryption under each key and a 128-bit tag.
Only retry identical ciphertext under the same ID.

| Payload | Authenticated context |
| --- | --- |
| Single | Format, role, vault, entry, epoch, root ID and length |
| Block | Format, role, vault, epoch, block ID, length and frame index zero |
| Manifest and page | Format, role, vault, epoch, root ID, plus page ID and ordinal for pages |
| Revision | Format, role, vault, entry, revision, operation, metadata key epoch, layout and root ID |

Expose the metadata key epoch in a versioned envelope header and authenticate
it with the revision. Keep the content key epoch, length and file digest
inside the encrypted revision. On rename or restore, seal the new revision
under the current metadata key while preserving the original content key
epoch. Never reuse blocks across content key epochs. Keep old keys available
to authorized readers while current files, history or recovery need them.
Missing keys defer the operation without modifying local files. A WholeV2
reference uses the legacy decoder and may lack length or digest. A tombstone
has null layout, root, content epoch, length and digest.

The manifest binds order and profile separately so a block can move unchanged.
The server can see sizes, timing, opaque IDs, epochs, layouts, partition
settings, membership, multiplicity and reuse. Timing can reveal order.
Paths, plaintext digests and assembly instructions stay encrypted. Vault
keys stay on devices. The server cannot attest to plaintext correctness.

Specify [deterministic CBOR](https://www.rfc-editor.org/rfc/rfc8949#section-4.2.1)
for contexts and manifests. Freeze field order, byte representation, key
derivation inputs and negative vectors across Rust and Wasm before security review.

## 4. Working memory

The current v2 upload estimate is plaintext plus three ciphertext lengths.
A 1 GB file can reserve roughly 4 GB. The proposed v3 limits cover active
buffers across scans, events, hashing, crypto, transport, installs and retries.

| Initial policy | Desktop and CLI | Mobile |
| --- | ---: | ---: |
| Shared budget | 128 MiB | 48 MiB |
| Reserved for notes and metadata | 24 MiB | 8 MiB |
| Concurrent large blocks across both directions | Start at 2, cap at 3 | 1 |
| Lookahead descriptors without bytes | 8 | 2 |

Reserve `4 × maximum block size + 4 MiB` per block, initially 28 MiB.
Use actual Single length for a maximum of 12 MiB. Prefer a bounded read of
at most 2 MiB plus one byte when choosing Single. Replan on growth.
Use one reusable 6 MiB cut buffer and charge any additional read-ahead.
Measure process RSS separately.

Acquire capacity before allocating or locking paths. Release buffers after
the final consumer. Reduce concurrency under pressure and defer work when
one block cannot fit. Avoid oversized exclusive admission. Prioritize notes
at the next slot while ensuring attachments progress. Apply bounds to v2,
previews, merges, configuration and journal replay. Preserve both versions
when a merge cannot fit. Require enforceable bounds for unknown lengths.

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

Keep the `synch.v1` WebSocket subprotocol. Clients advertise supported
content versions, layouts and profiles in `hello`. A missing capability
list implies a legacy client. Return `minReaderVersion`, `writeVersion`,
`writesPaused`, object limits and the default profile in `hello_ack` for
capable clients. Enforce the stored policy on every operation, including
HTTP and existing connections. A handshake cannot grant permanent access.

Use `contentRef` (version, layout and root ID) in negotiated entry, history,
commit and restore messages. A new upload also supplies `transferId`.
Expose logical length and file limit size separately from the root's stored
size. Deletion uses a null reference. After publication, `cursor_advanced`
signals peers to call `list_entry_states`. Keep membership pages and file
bytes on HTTP. Paths below are relative to `/v1/vaults/{vaultId}`.

| Request | Effect |
| --- | --- |
| `PUT /transfers/{t}` | Begin or resume a scoped upload |
| `PUT /transfers/{t}/single` | Combine reservation, binary upload and sealing, with metadata and ciphertext SHA-256 in headers |
| `PUT /transfers/{t}/members/{p}` | Declare up to 256 distinct Chunked children and return missing IDs |
| `PUT /transfers/{t}/objects/{id}` | Store a reserved root or declared child after length and checksum validation |
| `GET /transfers/{t}?after=…` | Page through acknowledged objects |
| `POST /transfers/{t}/renew` | Extend a valid session |
| `POST /transfers/{t}/seal` | Freeze a complete private root |
| `DELETE /transfers/{t}` | Release only this unpublished transfer's pins |
| `PUT /roots/{r}/reads/{id}` | Authorize a current or retained version and acquire or renew a device read lease |
| `GET /roots/{r}/objects/{id}` | Read the root or one of its declared children under the lease |
| `GET /roots/{r}/members?after=…` | Page through Chunked membership |
| `DELETE /roots/{r}/reads/{id}` | Release the read lease |

Bind entryId, mutationId, baseRevision, rootId, layout, logicalBytes,
rootCipherBytes, keyEpoch, expectedMembers and, for Chunked, profileId.
Check user, vault, device, access and request fingerprint on retries.
Use one PUT per object. [R2](https://developers.cloudflare.com/r2/objects/upload-objects/#part-size-limits)
and [S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)
multipart minimums would constrain small nonfinal parts. A normal Single
requires one storage PUT and one GET on a cache miss, excluding control traffic.

Persist block offsets, lengths and hashes incrementally. Recheck source
identity and hashes on a second pass. Keep unacknowledged ciphertext in a
bounded cache. Resolve lost responses from server state first. If ciphertext
is lost, resolve any ambiguous commit before restarting an unpublished plan
with new mutation and root IDs. Reuse verified blocks in the new session.

WebSocket `commit_mutations` accepts up to 100 mutations. Journal a stable
client-generated mutation ID per item, including restores. Scope receipts by
vault, local vault and mutation. Check current access and caller identity
first, then look up the receipt before checking base revision, transfer
expiry or history. Reject changes to the request fingerprint, including the
restore version ID, base revision and sealed metadata. Replay the original
result even after later edits or history expiry. Persist the restore source
revision with the receipt so the response survives history cleanup.
For new requests verify sealed roots, current references for renames and
eligible history for restores. Preserve newer local edits on late acknowledgements.

Hash the canonical mutation fields with SHA-256, excluding the transport
`requestId`. As an initial policy, retain successful receipts for 24 hours
from commit, independent of upload and history expiry. Retries do not
extend retention. After expiry, fetch the current revision and reconcile
with the journal before retrying. An absent receipt cannot prove failure.
Never rebase an ambiguous restore automatically. A receipt holds no object
pin and does not authorize a download.

## 6. Object keys and per-vault SQLite

| blobs.kind | R2 and S3 key |
| --- | --- |
| whole | `{vaultId}/{blobId}` |
| single | `{vaultId}/v3/singles/{rootId}/{generation}` |
| manifest | `{vaultId}/v3/manifests/{manifestId}/{generation}` |
| block | `{vaultId}/v3/blocks/{blockId}/{generation}` |
| page | `{vaultId}/v3/pages/{pageId}/{generation}` |

The manifest ID is the root ID. Generate random UUIDs unique across kinds
within a vault. For each new v3 reservation, generate a separate random
UUIDv4 on the server and persist it as `blobs.storage_generation` in the
reservation transaction. Use its canonical lowercase text in the physical
key. Keep logical IDs as TEXT for compatibility. Clients cannot choose the
generation. It stays out of manifests, encryption contexts and wire IDs.
Retries and reused blocks keep it. A new allocation after row removal gets
a fresh generation, so a delayed DELETE targets only the old physical key.
This also avoids reissuing a sequence after database recovery.

Before a point-in-time restore, suspend mutations and physical deletion
outside the database being restored. Keep that barrier in place on restart.
Drain outstanding operations and reconcile the restored references against
the exact storage keys before resuming. Database recovery cannot restore
deleted object bodies. Flag missing bodies for repair and quarantine extra
keys until reconciliation and grace have completed.

Derive keys in `server/platform/blob/object-key.ts` from the
authorized vault and database identity. Exclude names, paths, revisions,
ordinals and plaintext hashes. Write directly to final keys and control
visibility in SQLite. Reject v3 access through v2 endpoints. On disk, reserve
`.v3/` to avoid colliding with a legacy file named `v3`. Use direct lookups
for ordinary sync, quota and GC.

### Schema responsibilities

Keep seven application tables and add four. Exclude Drizzle's migration
journal from this count. Both runtimes use the same SQL and invariants.

| Tables | Change and responsibility |
| --- | --- |
| `entries`, `entry_versions` | Keep `blob_id` as the root reference. Add the one-time capture flag to entries only. |
| `blobs` | Extend the existing inventory with object kind, ownership, sizes, generation, integrity and GC state. |
| `coordinator_state` | Add independent reader, writer and pause settings, the default profile and usage epoch. |
| `maintenance_jobs`, `local_vault_connections`, `sync_access_revocations` | Keep existing tables. Schedule expiry and GC through the shared scheduler. |
| `root_members` | Store one durable edge per distinct manifest child with occurrence count. |
| `transfers`, `transfer_objects` | Track leases and temporary upload progress. Reads pin only their root. |
| `mutation_receipts` | Retain replay results separately from entry history and transfer cleanup. |

### Transaction boundaries

Enforce single-row bounds and uniqueness in SQLite. Enforce cross-table
rules inside the same transaction that changes the references. Route both
HTTP and WebSocket operations, including restores, through these checks.

- A non-deleted entry or version may reference only a Whole, Single or
  Manifest root. Require the correct owner for v3 and the exact authorized
  previous root for legacy reuse. Tombstones have no root.
- Only a Manifest can own membership rows. Children must be blocks or pages
  with the same entry and content epoch. A page belongs to one root and
  occurs once. Validate new edges at declaration so publication stays bounded.
- The upload must match its authenticated caller, device, entry, mutation,
  base revision, layout, root, epoch and lengths. Reject a mismatch before
  changing quota, history or the cursor.

1. **Reserve.** Check receipts and existing transfers before charging. Permit
   one open or sealed upload per root and per local vault and mutation.
   Resume identical requests, reject conflicting plans and close expired
   sessions transactionally before reusing an active index slot.
   Match Single to single and Chunked to manifest. Whole is
   read-only. Register the root in transfer_objects at declaration page −1
   with one occurrence. Count a missing root once. Never make it its own child.
2. **Declare.** Pin the validated profile and limits. Sort distinct child IDs
   and aggregate repeated occurrences. Atomically persist each page, membership,
   reservations, next page and totals. Accept identical retries and reject
   cross-page duplicates. Another transfer may reuse only a verified stored
   block with the same owner entry and content key epoch. Reject a second
   reservation of a still-missing ID. Wait for confirmation or replan with
   fresh IDs. Derive plaintext lengths from stored lengths and
   format overhead. Reject empty or oversized blocks and count short occurrences.
3. **Store.** Pin the checksum on first PUT. Perform storage I/O outside SQL.
   Only a verified missing-to-stored transition decrements missing_count.
   Check kind, length and checksum before accepting an existing object.
   Resolve ambiguous PUTs against storage. Never reuse a Single as a block.
4. **Seal.** Require a stored root, zero missing objects and a valid file
   limit. Persist the limit size and freeze membership. The combined Single
   endpoint commits reservation before I/O and confirms and seals afterwards.
5. **Publish.** Check access and receipts as in section 5. For a new
   mutation recheck write policy, base revision, lease and limits.
   Commit entry, history, root references, cursor and receipt atomically.
   Acquire durable references before releasing session pins. Broadcast after
   commit. Sealing, publishing and read renewal must avoid per-block rewrites.

On the first content edit that converts a current WholeV2 entry to v3,
capture the old revision with reason `before_v3` and a null bucket. Bypass
the five-minute automatic history bucket. Preserve the old root and encrypted
metadata without copying bytes or charging them twice. Set
`entries.v2_migration_captured` in that same publication transaction.
Failure rolls back the edit and capture together. Retain the flag through
renames, deletion, restores and history expiry. A retry or later edit of a
restored v2 version cannot trigger a second forced capture for that entry.
Apply the vault's normal retention period to the snapshot. Continue normal
automatic history and the existing before-delete and before-restore rules.

Single requires exactly one root of plaintext length plus format overhead,
zero children and child totals, and null profile fields. For Chunked, expected
members count distinct blocks plus pages. Require the occurrence-weighted
plaintext sum to equal L and `ceil(L/max) ≤ N ≤ ceil(L/min)` with
`1 ≤ N ≤ 524288`. Allow at most one short occurrence. Require zero pages
through 256 occurrences and `ceil(N/512)` thereafter. The client verifies
that only the final block is short using authenticated order.

## 7. Quota and accounting

Let E be actual stored bytes including framing, nonce and tag, or the exact
approved reservation before storage. Let n(b) count occurrences in one version.

| Measure | Calculation |
| --- | --- |
| Logical length L | Plaintext length, or Σ n(b) × plaintext length(b) |
| File limit size F | E(single), E(whole), or E(manifest) + Σ E(page) + Σ n(b) × E(b) |
| Vault usage U | Sum of blobs.size_bytes once per unique object ID, including reservations, history and pending or failed deletions |

Use L for progress. Keep unknown v2 lengths unknown. Even an empty Single has
positive F. Enforce positive max_file_size_bytes against F. Track database
and device cache costs separately.

For each root or declaration page, compute Δ over newly reserved IDs only.
Check `U + Δ ≤ storage_limit_bytes` and update rows and counters in one
transaction. Zero means unlimited. Roll back a rejected page completely.
Prior reservations survive until cleanup. Confirmation, retries, reuse,
sealing, publication and renames add zero. Never credit future deletions.
Allow reads and cleanup after quota reduction. Show remaining capacity as
`max(0, limit − U)`. Provider billing may lag reservations and cleanup.

### Worked example

Assume history has captured M7, each encrypted block occupies 4,194,336 bytes
and each manifest occupies 512 bytes, with no pages. Overhead is illustrative.
Each revision in section 3 has L = 16 MiB and F = 16,777,856 bytes.

| Event | Change | U in bytes |
| --- | ---: | ---: |
| Store M7 and A, B, C, D | +16,777,856 | 16,777,856 |
| Reserve M8 and X, sharing A, C, D | +4,194,848 | 20,972,704 |
| Retry and publish, retaining M7 | 0 | 20,972,704 |
| History expires during an active read | 0 | 20,972,704 |
| After release and grace, M7 deletion succeeds and B fails | −512 | 20,972,192 |
| Confirm B deletion on retry | −4,194,336 | 16,777,856 |
| Receive duplicate completion | 0 | 16,777,856 |

With a 20,000,000-byte limit the combined second reservation fails by
972,704 bytes. If a manifest references A three times, one membership row
records three occurrences. F counts three copies and U counts one.

## 8. Garbage collection

Current entries, retained history, active transfers and in-flight writes
protect objects. A pinned manifest protects its members. Read leases survive
history expiry, subject to access checks. Start with 24 hours since upload
progress and 15 minutes since read renewal. Renew before expiry and reject
new requests after revocation. Expired readers must revalidate the revision.

Use the same transactional eligibility check for scheduled GC, cancellation,
repair, history expiry and manual history purge. Check current and retained
roots, active transfer roots, active transfer objects, reverse membership
edges and unresolved I/O. Every remaining edge protects its child until
detached. Recheck under the claim transaction even after a candidate query
or a wait for a lock. Never delete storage based solely on a v2 reference
check or remove a reservation row before confirming physical deletion.

1. Recheck affected IDs on replacement, deletion, expiry or cancellation.
   Schedule pending_delete and the blob_gc deadline atomically when the
   last pin disappears. Allow a validated reference to cancel the proposed
   30-minute grace period.
2. At the deadline, recheck protection and writes transactionally. Claim
   an eligible root as retiring. Block new attachments, reads and restores.
3. Detach at most 256 manifest memberships per transaction. Check the reverse
   index and transfer pins before starting a child's own grace period. Resume
   from remaining rows after interruption. Other object kinds skip this step.
4. Recheck eligibility and set deleting with a unique gc_token. Forbid
   repinning or rewriting the ID. Capture the exact key including the v3
   generation before deleting outside the transaction.
5. On success or confirmed absence, remove only rows matching ID, generation,
   deleting state and token. Subtract only removed bytes in the same transaction.
   Duplicate or stale results subtract zero. Retry uncertain or failed deletes
   with exponential backoff and keep their charges.

Match PUT completions to the original reservation and generation.
Serialize PUTs per key and set io_until before writing. A timeout alone
cannot establish that a write has stopped. Reconcile uncertain writes before
deleting and reject late completions after a claim. Never recycle claimed IDs.
Reserved v3 objects become live on storage confirmation. Only a committed
reference publishes a file. Include legacy staged objects in U and keep
legacy stale-upload warnings separate from long-running v3 sessions.

### Expiry and purge

Use `maintenance_jobs` for GC, transfer expiry, terminal transfer cleanup
and receipt expiry. Keep the earliest deadline for each job. Process at
most 256 rows per batch and reschedule remaining work. Query one transfer
phase at a time with `WHERE phase = ? AND expires_at <= ? ORDER BY
expires_at, transfer_id LIMIT 256` so the TTL index supplies the order.
Compare phase deadlines to schedule the next run.

- Retain affected root IDs, delete expired versions and recheck those roots
  for GC in one transaction.
- Close expired open or sealed sessions and recheck root protection in
  the same transaction. On commit or close, make terminal sessions due
  for cleanup immediately. Remove their detail rows in batches before
  removing the parent. Never release a committed file's durable references.
- Delete expired receipts using their expiry index. No file lookup is needed.

For full vault deletion, persist the access revocation, stop new work, drain
I/O and confirm removal of the vault's storage prefix. Keep the vault blocked
across restarts. Clear rows in dependency order with foreign keys enabled.

1. Remove `transfer_objects`, then `transfers` and `mutation_receipts`.
2. Remove `root_members`, `entry_versions` and `entries`, then `blobs`.
3. Clear maintenance jobs, local connections and coordinator state. Preserve
   the deletion marker in `sync_access_revocations` to reject old tokens.

Resume interrupted batches under the deletion marker. Keep the purge job
until the final cleanup transaction.

Increment usage_epoch on each usage change. Reconcile in key order and
correct counters only if the epoch stayed constant. Recheck orphaned keys
after grace. Flag missing referenced objects for repair.

## 9. Download and recovery

Authenticate revision metadata, check bounds and free space, then write
verified bytes to a private temporary file excluded from sync. Verify every
block, complete length and file digest. Journal operation, layout, root,
paths, expected local and remote versions, recovery phase and verified
contiguous offset. Keep plaintext out of the sync database and retry queue.

Restart incomplete Single downloads. For Chunked, validate the staged prefix
and rebuild hash state before continuing. Restart safely if validation or
truncation is unavailable. Recheck path ownership, revisions, attachment,
rules and local edits under lock immediately before installation. Create
without clobbering or replace conditionally. Preserve both files on a race.
Recover related renames together. After a crash compare original, temporary
file, backup and target before retrying. Complete only the database update
if installation already succeeded. Avoid duplicate conflict copies.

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

Page changes over (R,T] by (updatedSeq, entryId), starting at 100 rows and
capping at 500 plus a response byte limit. Persist the window and continuation
with each page. Entries moving beyond T are eligible next time. Page absence
cannot establish deletion. Avoid recounting the window on every page.
Use separate SQL for the first page and subsequent pages. For a validated
continuation inside the window, seek directly with
`(updated_seq, entry_id) > (?, ?) AND updated_seq <= ?` in index order.
Avoid nullable OR predicates that rescan from R. Test first and late pages
with the same limit, checking both query plans and work per returned row.

- **Received cursor R** advances to T only after the final page and durable
  storage of authenticated metadata and outstanding work.
- **Inbox** keeps the latest revision, path, root, deletion flag, earliest
  unresolved sequence, path dependencies and deferral reason per entry.
  Preserve the original edit base across newer arrivals.
- **Applied cursor A** equals R when settled, otherwise the lesser of R and
  the earliest unresolved sequence minus one. Never advance it from the
  largest push acknowledgement. Reinclude files by ID and dependent paths.

If video 41 stalls and note 42 succeeds, persist R = 42 and A = 40. Resume
the video locally and query beyond 42 on reconnect. Advance A to 42 after
installation. An explicit remote-only policy can settle metadata without
claiming installation.

A million 1 MB files need a million Single objects before history. A thousand
1 GB files at a 4 MiB mean need roughly 239,000 blocks plus roots and any
pages. Model item count, version churn and retained bytes independently.

### Single database capacity

Keep entries, history, reservations, receipts, membership and GC in one
SQLite database per vault on both runtimes. Keep object bodies in storage.
Cloudflare's [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
include 10 GB per SQLite-backed object on Workers Paid, 1 GB on Free
and 100 bound parameters per query.
Split declarations into smaller SQL statements inside the page transaction.
Track database bytes, indexes, history growth and pending cleanup separately
from U. Warn before exhausting capacity and reserve headroom for commits
and cleanup. If a new allocation would consume that headroom, reject it
with a distinct metadata capacity error. Allow reads, cancellation and GC.
Never silently shorten retention. A 1 TB payload target assumes a file count
and history workload that fit this single database.

## 11. Plugin-only mobile support

Apply the same Single and Chunked formats on every device. A 2 MiB cutoff
selects a layout only. Evaluate each operation independently for the actual
OS, Obsidian version and WebView. No companion service or native extension
is required. A device can download a new large file even when it cannot
upload or replace one.

| Operation | Required capability | If unavailable |
| --- | --- | --- |
| Download to a new path | Bounded staged writes and safe creation without overwriting another file | Show remote metadata and defer installation |
| Replace an installed file | Staging plus verification of local changes and safe conditional replacement | Keep the local copy and show a pending update |
| Upload a local file | Stable bounded reads for planning and transfer, or a proven whole-file memory bound | Keep the local edit pending |
| Delete an installed file | Verify the installed file is unchanged and still owned by this entry | Preserve it and flag the unresolved deletion |

**Download.** For a 1 GB Chunked file, verify the manifest and stream its
pages. Fetch one encrypted block at a time, authenticate it, update the
whole-file hash, append the verified bytes to a private staging file and
release the buffers. Never concatenate the blocks in memory. Check final
length and digest before installation under section 9. Reserve disk for the
complete file and any backup. If the staged prefix cannot be verified after
interruption, restart the download. No local chunker is needed to read v3.

The [Obsidian API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts)
offers `appendBinary` since 1.12.3. Verify that appending and installing
avoid whole-file buffering on the device, including in the native bridge.
Test disk exhaustion, path collisions, background termination and restart.
Do not enable a write path until these checks pass.

**Upload.** MinCDC needs a stream of local plaintext before encryption.
`readBinary` returns a whole ArrayBuffer without an offset or length. A
prior stat cannot prevent growth. Splitting that buffer afterwards still
costs the full allocation. Test `getResourcePath` with streaming `fetch`
for bounded memory, repeatable reads and source identity on each supported
combination. Do not assume Range support or fall back to unbounded reads.
Where available, permit a user-selected file via the file picker and
[File.slice](https://developer.mozilla.org/en-US/docs/Web/API/Blob/slice).
Revalidate reselected files after interruption.

Continue syncing notes and other eligible files. List remote size and status
without creating placeholders or rewriting links. Distinguish deliberate
remote-only policy from unsupported operations and insufficient space.
Never interpret an unreadable local file as absent. Preserve both paths on
an unresolved rename and retry when capabilities, revision or intent change.

## 12. Implementation and rollout

1. Freeze message contracts, content references, cryptographic vectors and
   error handling. Deploy additive migrations, object storage, transfers,
   receipts and GC on both servers with v2 defaults. Verify with a test
   client before enabling v3 for any production vault.
2. Extend the shared engine, native and plugin adapters with bounded sources
   and recoverable installations. Preserve open-file identity, vault boundaries,
   symlink checks and Obsidian event handling. Verify bounded v2 current and
   history reads. Initialize both durable cursors from the last safe checkpoint.
   Test paged reconciliation, interruption, moves and reinclusion.
3. Ship typed references, journals, all readers and the `before_v3` history
   reason. Verify Rust and Wasm against shared vectors. Exercise CLI, desktop
   and mobile independently.
4. Pause new writes, resolve ambiguous commits and drain or reject pending
   legacy uploads. Recheck capabilities on existing sessions and reconnects.
   Switch both versions atomically per vault, then resume compatible clients.
   Replan unpublished edits from verified sources. Never silently downgrade.

| Vault state | min_reader_version | write_version | writes_paused |
| --- | ---: | ---: | ---: |
| Migrated, v2 active | 2 | 2 | 0 |
| Preparing activation | 2 | 2 | 1 |
| v3 active | 3 | 3 | 0 |
| v3 publication suspended | 3 | 3 | 1 |

The write pause blocks new uploads, content changes, renames, deletes and
restores. Allow authorized reads, receipt replay, cancellation and cleanup.
The broader repair pause and access revocations take precedence. After v3
activation, roll back by pausing writes. Keep v3 readers, history and GC
available. Never lower either version while v3 content remains reachable.

## 13. Validation and limits

Isolated synthetic tests used mincdc 0.1.0 and fastcdc 5.0.0. Eight 100 MiB
inputs retained identical boundaries with 17,011-byte input fragments.
A 1 GB sample produced 229 blocks. Restarting at byte 519,256,119 after
120 blocks reproduced the remaining 109 cuts. The tail was 1,400,926 bytes.

Across 48 paired in-memory runs per platform, selecting the profile once
per file reproduced all 194 boundaries. Median paired overhead was +0.017%
on native ARM64 and +0.036% on Node 24 Wasm, within measurement variation.
These measurements exclude file I/O, crypto, network and mobile performance.

| Profile after overwriting one byte at 50 MiB | Median new unique plaintext across eight 100 MiB files |
| --- | ---: |
| Preserve MinCDC Hash4 2–6 MiB | 4.36 MiB |
| Change bounds to 1–7 MiB | 43.37 MiB |
| Switch to FastCDC 2020 at 1/4/8 MiB | 100.00 MiB |

SQLite models paged through a million synthetic records and reopened after
801 pages. Earlier transaction models exercised shared blocks, retries,
quota rollback, retained history, leases, partial deletion and duplicate
tokens. External deletion results were simulated.

Local Miniflare and Node better-sqlite3 checks applied migrations 0000–0008,
seeded 10,000 legacy blob rows and applied the appendix statement by
statement. Both retained all legacy rows as Whole and started in v2 mode.
Both rejected duplicate active mutations, invalid transfer totals and
incomplete seals. The ordered purge succeeded with foreign keys enabled.
Phase-specific expiry queries used the TTL index without a temporary sort.
Direct SQL can still create invalid cross-table relationships. Test section
6 through the server before activation, especially direct block references
and membership under a non-manifest root.

Before release, verify empty files, both sides of the 2 MiB threshold,
prefix insertions, repeated blocks, corruption, interrupted transfers,
concurrent edits, restore, quota and GC races. Verify one forced capture
across conversion retries, restore replay after history expiry, stale
deletion after ID reuse, key rotation and metadata capacity rejection.
Test mobile download on a host without bounded local reads, with separate
cases for new and occupied paths. Measure peak RSS and note
latency under load on real devices. Production v3 and R2 integration remain
untested. The baseline Plus limits of 100 MB per file and 5 GB per vault
require a policy change or self-hosting for this target. Budget separately
for history, metadata, reservations and installation space.

See [memory safety](sync-memory-safety.md), [cursor checkpointing](sync-cursor-checkpointing.md)
and [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md).

## Appendix. Proposed vault database migration

Review draft against `apps/api/drizzle-do/0008_sync_access_revocations.sql`.
Ship Drizzle definitions, migration journal, bundle, adapters, state
validation and cleanup together. Retain the existing state and delete_after
index. Membership foreign keys prevent premature removal. Validate leases
transactionally because expired transfer records may outlive objects.
Single has zero child sums. Cross-row invariants belong to section 6.
Use a separate Drizzle statement breakpoint for each statement when packaging
the migration. Measure upgrade time on populated vaults before deployment.
New CHECK constraints and indexes can scan existing rows. Keep foreign keys
enabled and verify the legacy usage counter and object keys after upgrade.

```sql
ALTER TABLE blobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'whole'
    CHECK (kind IN ('whole','single','manifest','page','block'));
ALTER TABLE blobs ADD COLUMN logical_size_bytes INTEGER
    CHECK (logical_size_bytes >= 0 AND
           (kind <> 'single' OR
            (logical_size_bytes IS NOT NULL AND logical_size_bytes <= 2097152)));
ALTER TABLE blobs ADD COLUMN limit_size_bytes INTEGER CHECK (limit_size_bytes >= 0);
ALTER TABLE blobs ADD COLUMN owner_entry_id TEXT;
ALTER TABLE blobs ADD COLUMN key_epoch TEXT;
ALTER TABLE blobs ADD COLUMN cipher_sha256 BLOB CHECK (cipher_sha256 IS NULL
    OR (typeof(cipher_sha256) = 'blob' AND length(cipher_sha256) = 32));
ALTER TABLE blobs ADD COLUMN stored_at INTEGER;
ALTER TABLE blobs ADD COLUMN gc_token TEXT;
ALTER TABLE blobs ADD COLUMN io_until INTEGER;
ALTER TABLE blobs ADD COLUMN storage_generation TEXT
    CHECK ((kind = 'whole' AND storage_generation IS NULL) OR
           (kind <> 'whole' AND storage_generation IS NOT NULL
            AND length(storage_generation) = 36
            AND storage_generation GLOB '????????-????-4???-[89ab]???-????????????'
            AND length(replace(storage_generation, '-', '')) = 32
            AND storage_generation NOT GLOB '*[^0-9a-f-]*'
            AND length(coalesce(owner_entry_id, '')) > 0
            AND length(coalesce(key_epoch, '')) > 0
            AND size_bytes > 0
            AND (state <> 'deleting' OR length(coalesce(gc_token, '')) > 0)
            AND (state <> 'live' OR (stored_at IS NOT NULL AND cipher_sha256 IS NOT NULL))));
CREATE UNIQUE INDEX idx_storage_generation ON blobs(storage_generation)
    WHERE storage_generation IS NOT NULL;
ALTER TABLE entries ADD COLUMN v2_migration_captured INTEGER NOT NULL DEFAULT 0
    CHECK (v2_migration_captured IN (0,1));
ALTER TABLE coordinator_state ADD COLUMN min_reader_version INTEGER NOT NULL DEFAULT 2
    CHECK (min_reader_version IN (2,3));
ALTER TABLE coordinator_state ADD COLUMN write_version INTEGER NOT NULL DEFAULT 2
    CHECK (write_version IN (2,3) AND write_version = min_reader_version);
ALTER TABLE coordinator_state ADD COLUMN writes_paused INTEGER NOT NULL DEFAULT 0
    CHECK (writes_paused IN (0,1));
ALTER TABLE coordinator_state ADD COLUMN usage_epoch INTEGER NOT NULL DEFAULT 0
    CHECK (usage_epoch >= 0);
ALTER TABLE coordinator_state ADD COLUMN default_profile_id TEXT NOT NULL
    DEFAULT 'mincdc-hash4-v1-2m-6m';

CREATE TABLE root_members (
    root_id TEXT NOT NULL REFERENCES blobs(blob_id),
    object_id TEXT NOT NULL REFERENCES blobs(blob_id),
    occurrences INTEGER NOT NULL CHECK (occurrences BETWEEN 1 AND 524288),
    PRIMARY KEY (root_id, object_id),
    CHECK (root_id <> object_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_members_object ON root_members(object_id, root_id);

CREATE TABLE transfers (
    transfer_id TEXT PRIMARY KEY NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('upload','read')),
    user_id TEXT NOT NULL, local_vault_id TEXT NOT NULL, entry_id TEXT NOT NULL,
    root_id TEXT NOT NULL, mutation_id TEXT, base_revision INTEGER,
    layout TEXT NOT NULL CHECK (layout IN ('whole','single','chunked')),
    profile_id TEXT, min_bytes INTEGER, max_bytes INTEGER,
    short_count INTEGER NOT NULL DEFAULT 0 CHECK (short_count BETWEEN 0 AND 1),
    phase TEXT NOT NULL CHECK (phase IN ('open','sealed','committed','closed')),
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    next_page INTEGER NOT NULL DEFAULT 0 CHECK (next_page >= 0),
    expected_members INTEGER, declared_members INTEGER NOT NULL DEFAULT 0,
    missing_count INTEGER NOT NULL DEFAULT 0 CHECK (missing_count BETWEEN 0 AND declared_members + 1),
    block_count INTEGER NOT NULL DEFAULT 0 CHECK (block_count BETWEEN 0 AND 524288),
    page_count INTEGER NOT NULL DEFAULT 0 CHECK (page_count BETWEEN 0 AND 1024),
    plain_sum INTEGER NOT NULL DEFAULT 0 CHECK (plain_sum BETWEEN 0 AND 9007199254740991),
    limit_sum INTEGER NOT NULL DEFAULT 0 CHECK (limit_sum BETWEEN 0 AND 9007199254740991),
    CHECK (direction <> 'read' OR (
        phase IN ('open','closed') AND mutation_id IS NULL AND base_revision IS NULL
        AND expected_members IS NULL AND declared_members = 0 AND missing_count = 0
        AND next_page = 0 AND block_count = 0 AND page_count = 0
        AND short_count = 0 AND plain_sum = 0 AND limit_sum = 0
    )),
    CHECK (direction <> 'upload' OR (
        layout IN ('single','chunked')
        AND mutation_id IS NOT NULL AND length(mutation_id) > 0
        AND base_revision IS NOT NULL AND base_revision >= 0
        AND expected_members IS NOT NULL AND expected_members BETWEEN 0 AND 525312
        AND declared_members BETWEEN 0 AND expected_members
        AND (phase NOT IN ('sealed','committed') OR
             (missing_count = 0 AND declared_members = expected_members))
    )),
    CHECK (
        (direction = 'upload' AND layout = 'chunked'
         AND expected_members > 0
         AND profile_id IS NOT NULL AND length(profile_id) > 0
         AND min_bytes IS NOT NULL AND max_bytes IS NOT NULL
         AND min_bytes > 0 AND max_bytes >= min_bytes)
        OR
        ((direction = 'read' OR layout = 'single')
         AND profile_id IS NULL AND min_bytes IS NULL AND max_bytes IS NULL)
    ),
    CHECK (direction <> 'upload' OR layout <> 'single' OR (
        expected_members IS 0 AND declared_members = 0 AND next_page = 0
        AND block_count = 0 AND page_count = 0 AND short_count = 0
        AND plain_sum = 0 AND limit_sum = 0 AND missing_count IN (0,1)
    ))
) STRICT;
CREATE INDEX idx_transfer_ttl ON transfers(phase, expires_at, transfer_id);
CREATE INDEX idx_transfer_root ON transfers(root_id, phase, expires_at);
CREATE UNIQUE INDEX idx_one_writer ON transfers(root_id)
    WHERE direction = 'upload' AND phase IN ('open','sealed');
CREATE UNIQUE INDEX idx_active_upload_mutation ON transfers(local_vault_id, mutation_id)
    WHERE direction = 'upload' AND phase IN ('open','sealed');

CREATE TABLE transfer_objects (
    transfer_id TEXT NOT NULL REFERENCES transfers(transfer_id),
    object_id TEXT NOT NULL, declaration_page INTEGER NOT NULL CHECK (declaration_page >= -1),
    occurrences INTEGER NOT NULL CHECK (occurrences BETWEEN 1 AND 524288),
    status TEXT NOT NULL CHECK (status IN ('missing','stored','reused')),
    PRIMARY KEY (transfer_id, object_id),
    CHECK (declaration_page <> -1 OR occurrences = 1)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_transfer_page ON transfer_objects(transfer_id, declaration_page, object_id);
CREATE INDEX idx_transfer_object ON transfer_objects(object_id, transfer_id);

CREATE TABLE mutation_receipts (
    local_vault_id TEXT NOT NULL, mutation_id TEXT NOT NULL,
    user_id TEXT NOT NULL, entry_id TEXT NOT NULL,
    request_hash BLOB NOT NULL CHECK (length(request_hash) = 32),
    restore_source_revision INTEGER CHECK (restore_source_revision > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    cursor INTEGER NOT NULL CHECK (cursor > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    PRIMARY KEY (local_vault_id, mutation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_receipt_expiry ON mutation_receipts(expires_at);
```
