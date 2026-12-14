# Synch v3 sync design

**Proposal · 2026-12-12** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.
The active sync path still writes v2. Section 8 describes the shared server
GC and request handling. The v3 protocol, schema and transfer protections
are planned for a follow-up PR.

After activation, **every new or edited file uses the same v3 block format**.
Partition plaintext with FastCDC 2020 using fixed 1/4/8 MiB minimum, target
and maximum sizes. Reference the block directly when there is one cut.
For two or more occurrences, reference a manifest that orders the blocks.

| Root kind | When to use it | How to read it |
| --- | --- | --- |
| `block` | One block, including an authenticated zero-length block for an empty file | Decrypt the block as the file |
| `manifest` | Two or more block occurrences | Read Manifest v1, any index pages and the blocks in order |
| `whole` | Existing v2 content only | Decode the original v2 ciphertext |

The root kind selects the decoder. A page can only belong to a manifest.
A block can serve as a root and a manifest child
at the same time, sharing one ciphertext, storage key and quota charge.

A 1 TB vault is a design target. Bound active buffers independently of file
size and bound work per change independently of vault size. Validate with
representative files, synthetic metadata and accounting models.

Keep one sync database per vault, with no sharding. Existing v2 content
stays in place until edited. Protect the previous revision on every
v2-to-v3 content conversion. Mobile clients choose download, replacement
and upload support independently, using only Obsidian plugin capabilities.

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

- Represent a content reference as `WholeV2(blobId)`, `Block(blockId)`
  or `Manifest(manifestId)`. A tombstone has no content reference.
- Journal the operation ID, source identity, base revision, local key versions
  and partition version before scanning. Pin the resulting content reference,
  length, digest and any manifest version before sealing revision metadata.
  Resume with the same cuts and object IDs.
- Renames and authorized restores preserve the root and rebind metadata.
  Recompute cuts on edits, merges and conflict copies. Growing or shrinking
  a file can change the root kind in an ordinary edit. Preserve the entry
  ID across these changes and retain older versions until GC.
  Existing v2 files migrate on edit without a vault-wide rewrite.
  Reading and scanning never trigger migration.
- A source exposes bounded sequential reads and identity checks. Random
  access is optional. Only a ready result permits commit. Distinguish source
  changes, retry deadlines, cancellation, quota, space and unsupported hosts.
  Ignore stale completions for a different operation, content reference
  or key version.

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
entry ID needs fresh blocks. Spill large indexes to disk. The FastCDC gear
hash has no role in identity. A full sequential local scan may be required.

```text
revision 7    M7 -> A B C D
revision 8    M8 -> A X C D
```

In this separate example the client uploads X and M8. If history retains
M7, it protects B. An insertion can shift offsets and affect neighboring cuts.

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

Repeated block IDs must agree on length and digest. Verify each occurrence,
the sum of plaintext lengths and the whole-file digest. Compare the distinct
set of authenticated block and page IDs with the server's membership set.
Use a disk-backed index when necessary.

### E2EE

Keep v2 vectors unchanged. Derive separate keys by role, key version and immutable
object ID using [HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869).
Use [AES-256-GCM](https://developer.mozilla.org/en-US/docs/Web/API/AesGcmParams)
with a unique 96-bit nonce per encryption under each key and a 128-bit tag.
Only retry identical ciphertext under the same ID.

| Payload | Authenticated context |
| --- | --- |
| Block | Format, role, vault, content key version, block ID, length and frame index zero |
| Manifest and page | Format, role, vault, content key version, root ID, plus page ID and ordinal for pages |
| Revision | Format, role, vault, entry, revision, operation, metadata key version, root kind and root ID |

Use the same header, key derivation, role and authenticated context for
every block. Keep the revision's root kind, parent ID and position out
of the block context so references can change without changing ciphertext.

Clients select the metadata key using the version in the envelope header
and authenticate that header with the revision. Every v3 revision binds
the entry to `rootKind` and `rootId`. Authenticate this pair before choosing
a decoder. Reject any mismatch with the advertised reference. Keep the
content key version, length and file digest inside the encrypted revision.

- `block` — Authenticate the block under the root ID and verify its length
  and SHA-256 against the revision, including for empty input.
- `manifest` — Verify the manifest's key version, total length and file
  digest against the revision before using its ordered records to
  authenticate blocks.
- `whole` — Use the legacy decoder. Original v2 revisions retain their
  existing authentication rules and may lack length or digest.

A tombstone has a null content reference, content key version, length and digest.

On rename or restore, seal the revision under the current metadata key
while preserving the original content key version. Keep old keys available
to authorized readers while current files, history or recovery need them.
When editing under a new content key, encrypt all blocks with fresh IDs.
A password change that only rewraps the same key does not require new cuts
or ciphertext. Defer operations on missing keys. Reject mismatched versions
or failed authentication before publishing or installing the file.

Clients enforce key compatibility on reuse and resume. The server checks
entry ownership and storage integrity. It cannot verify which key encrypted
a block. The metadata envelope header can reveal its key version. The
content key version stays out of object rows, storage keys and transfer
fields. Sizes, timing, opaque IDs, root kinds, membership and reuse remain
visible. The encrypted manifest binds block order and repetitions, though
timing may reveal some order. Paths and plaintext digests stay encrypted.
Vault keys stay on devices.

Specify [deterministic CBOR](https://www.rfc-editor.org/rfc/rfc8949#section-4.2.1)
for contexts and manifests. Freeze field order, byte representation, key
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
The current v2 admission policy stays in effect until v3 integration.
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

### Release checks during sync

The plugin and CLI send their installed version in the first `hello` on
every sync WebSocket, including reconnects and isolated history sessions.
They do not call HTTP `version-check` at startup or before sync. Sign-in,
ordinary HTTP requests and sync token issuance and renewal are independent
of this check.

```json
{
  "type": "hello",
  "requestId": "hello-1",
  "lastKnownCursor": 0,
  "clientType": "obsidian-plugin",
  "clientVersion": "0.7.0"
}
```

1. The server compares `clientVersion` (strict `x.y.z`) with the
   `minClientVersion` entry for `obsidian-plugin` or `cli` in
   [metadata.json](../apps/api/metadata.json). Only heartbeats are
   allowed before a successful hello apart from the hello itself.
2. If the client is too old, close with code `4406` and reason
   `update_required` before sending `hello_ack`. Otherwise store the
   client type and version in the socket session and include the server
   release from `metadata.json` as `apiVersion` in `hello_ack`.
   Preserve them across reauthentication and subscription changes.
3. The [shared Rust runtime](../crates/sync-runtime/src/realtime/version.rs)
   defines `MIN_SUPPORTED_API_VERSION` for both the plugin and CLI. Keep it
   at `None` until v3 so older servers may omit `apiVersion`. This does
   not affect the server's minimum client check. Once enabled, compare
   `apiVersion` against the minimum using `YYYY.MM.DD[.N]` by date
   and numeric build, with the unsuffixed release first. A missing,
   malformed or older release stops sync with `server_update_required`.
   Prompt for a server update and stop automatic retries.
4. On wake the Durable Object compares each restored client's version
   against its own current minimum. Close only outdated connections
   with `4406`. No policy snapshot, broadcast or polling is needed.
5. On `4406`, stop automatic retries, preserve local state and prompt
   for a client update. The code alone is sufficient. If the close
   frame is lost, normal reconnection repeats the check in `hello`.

During rollout, allow legacy plugins to omit both fields together and
keep existing attachments without a client identity usable. Keep
`GET /v1/obsidian-plugin/version-check` and its `apiMajor: 1` field
for those plugins. A claimed version is a compatibility hint. Vault
safety still depends on enforcing the protocol capabilities below.

### Protocol capabilities

Keep the `synch.v1` WebSocket subprotocol. Clients advertise supported
content versions and root kinds in `hello`. A missing capability
list implies a legacy client. Return `minReaderVersion`, `writeVersion`,
`writesPaused` and object limits in `hello_ack` for
capable clients. Enforce the stored policy on every operation, including
HTTP and existing connections. A handshake cannot grant permanent access.

### Content references and transfers

Use `contentRef = { rootKind, rootId }` in negotiated entry, history,
commit and restore messages. The kind identifies the content format.
`whole` uses v2, while `block` and `manifest` use v3. A new upload also
supplies `transferId`. Deletion uses a null reference.

Report only the root's stored ciphertext size in cleartext. Clients read
the file length from authenticated, encrypted revision metadata before
planning a download. A manifest's stored size cannot predict the assembled
file size. After publication, `cursor_advanced` signals peers to call
`list_entry_states`. Keep membership pages and file
bytes on HTTP. Paths below are relative to `/v1/vaults/{vaultId}`.

| Request | Effect |
| --- | --- |
| `PUT /transfers/{t}` | Create or resume a transfer. Seal a block root in this request or open a manifest upload |
| `PUT /transfers/{t}/members/{p}` | Declare up to 256 distinct manifest children and return missing IDs |
| `PUT /transfers/{t}/objects/{id}` | Store the reserved manifest or a declared child after length and checksum validation |
| `GET /transfers/{t}?after=…` | Return the transfer phase, root status and a page of declared children, if any |
| `POST /transfers/{t}/renew` | Extend a valid session |
| `POST /transfers/{t}/seal` | Seal a complete manifest upload and freeze its membership |
| `DELETE /transfers/{t}` | Close the unpublished upload and release its root lease |
| `PUT /roots/{r}/reads/{id}` | Acquire or renew a device read lease for a manifest or legacy whole root |
| `GET /roots/{r}/objects/{id}` | Authorize and stream a direct block, or read an object under a device lease |
| `GET /roots/{r}/members?after=…` | Page through manifest membership under the read lease |
| `DELETE /roots/{r}/reads/{id}` | Release a device read lease |

### Upload by root kind

Generate and journal `transferId` on the client before the first request.
Send `entryId`, `mutationId`, `baseRevision`, `contentRef`, `rootCipherBytes`,
`expectedMembers` and `reuseRoot` in the headers of `PUT /transfers/{t}`.
Persist a SHA-256 fingerprint of these canonical fields and the supplied
ciphertext checksum, if any, in `transfers.request_hash` at reservation.
Check user, vault, device, access and fingerprint on retries.

**Block root.** Match v2's two sequential client round trips for an
ordinary upload on established connections, excluding retries.

```text
HTTP PUT /transfers/{t}   → reserve, store and seal  → sealed
WS   commit_mutations     → publish                  → commit acknowledgement
```

Set `expectedMembers = 0`. For a new block, include the ciphertext SHA-256
in the headers and stream the encrypted block as the request body. Even
an empty file sends its authenticated envelope. Set `reuseRoot = true`
only to reference a confirmed block by ID. Omit the body in that case.
The server pins and seals the reused block without a storage PUT.
Return `sealed` only after the section 6 checks succeed. Proceed directly
to commit without a status query, separate object PUT or seal request.

**Manifest root.** Begin with a bodyless PUT and set `expectedMembers`
to the distinct block and page count. Declare membership, upload missing
children and the manifest via `PUT /transfers/{t}/objects/{id}`, then
call `POST /transfers/{t}/seal` before commit. Only manifest transfers
accept these separate declaration, object upload and seal requests.

Use one storage PUT per new object. [R2](https://developers.cloudflare.com/r2/objects/upload-objects/#part-size-limits)
and [S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)
multipart minimums would constrain small nonfinal parts.

### Upload retry and commit

If the block PUT response is lost, query the transfer by ID. Commit a
sealed transfer directly. For an open transfer, let the server reconcile
outstanding writes. Resend the original PUT with identical ciphertext
only if the block is still missing. A matching retry of a sealed transfer
returns its status without charging, storing or sealing again. If the
commit response is lost, replay the original mutation for receipt lookup.

Persist block offsets, lengths and hashes incrementally. Recheck source
identity and hashes on a second pass. Keep unacknowledged ciphertext in a
bounded cache. Resolve lost responses from server state first. If ciphertext
is lost, resolve any ambiguous commit before restarting an unpublished plan
with a new mutation ID and fresh IDs for newly encrypted objects. Reuse
verified, confirmed blocks in the new session.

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

### Download by root kind

**Block root.** With revision metadata already available, match v2's one
client round trip on an established connection. One GET returns the
ciphertext and requires one storage GET on a cache miss. The client sends
no lease creation, renewal or release requests.

```text
GET /roots/{r}/objects/{r}  → authorize and pin → stream ciphertext → release
```

Send the entry ID and requested revision with the GET. Require the two
path IDs to match and the stored root kind to be `block`. In one transaction,
verify access to that exact current or retained revision, check that it
directly references the live block owned by the entry and acquire the
server-managed read lease described in section 8. Open the storage stream
only after the transaction commits. A manifest edge alone never grants
direct access to a block.

**Manifest root.** Acquire a device lease before fetching the manifest.
Use it across membership queries, page reads and block reads. Check
membership for each child, renew before expiry and release after the last
read. The manifest GET itself requires this lease even when the two path
IDs match. Legacy `whole` roots retain the explicit device lease and the
decoder in section 4.

Section 8 tracks an [open question about direct block leases](#can-gc-grace-cover-direct-block-reads).

## 6. Object keys and per-vault SQLite

| blobs.kind | R2 and S3 key |
| --- | --- |
| whole | `{vaultId}/{blobId}` |
| manifest | `{vaultId}/v3/manifests/{manifestId}/{generation}` |
| block | `{vaultId}/v3/blocks/{blockId}/{generation}` |
| page | `{vaultId}/v3/pages/{pageId}/{generation}` |

Use the object's ID as `rootId` and its stored `blobs.kind` as `rootKind`.
A block keeps kind `block` whether referenced directly or by a manifest.
Generate random UUIDs unique across kinds within a vault.
For each new v3 reservation, generate a separate random
UUIDv4 on the server and persist it as `blobs.storage_generation` in the
reservation transaction. Use its canonical lowercase text in the physical
key. Clients cannot choose the generation. It stays out of manifests,
encryption contexts and wire IDs.
Retries and reused blocks keep it. A new allocation after row removal gets
a fresh generation, so a delayed DELETE targets only the old physical key.
This also avoids reissuing a sequence after database recovery.

### UUID storage in SQLite

The proposed migration introduces two UUID fields. Store each as 16 bytes
in canonical UUID byte order. Use a shared Drizzle codec on both runtimes.
Application code uses lowercase, hyphenated strings. Keep that representation
in HTTP paths, WebSocket messages and physical object keys wherever those
identifiers appear. Bind binary values in raw SQL, including lookup keys.

| Column | Representation and lifetime |
| --- | --- |
| `blobs.storage_generation` | Unique UUIDv4 per physical v3 allocation. Null for legacy objects. |
| `transfers.transfer_id` | One UUID per upload session or read lease. |

Store UUIDs and their references as 16-byte BLOBs. Better Auth user IDs
remain TEXT. Digests and request hashes remain 32-byte values.

### Recovery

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

Keep seven application tables and add three. Exclude Drizzle's migration
journal from this count. Both runtimes use the same SQL and invariants.

| Tables | Change and responsibility |
| --- | --- |
| `entries`, `entry_versions` | Keep both schemas unchanged. Use `blob_id` to look up the root kind. |
| `blobs` | Extend the existing inventory with object kind, ownership, generation, integrity and GC state. |
| `coordinator_state` | Add reader and writer versions, write pause and usage epoch. |
| `maintenance_jobs`, `local_vault_connections`, `sync_access_revocations` | Keep existing tables. Schedule expiry and GC through the shared scheduler. |
| `root_members` | Record each distinct manifest child once at declaration. Use the same edge for upload resume, reads and GC. |
| `transfers` | Pin one root per upload, device read lease or server-managed block GET. Keep upload progress counters on the session. |
| `mutation_receipts` | Retain replay results separately from entry history and transfer cleanup. |

### Validation and transaction boundaries

| Layer | Responsibility |
| --- | --- |
| HTTP and WebSocket | Parse the wire format and reject malformed requests. |
| Domain | Validate object metadata, root kind, transfer progress, seal prerequisites and compatible reader and writer versions. |
| SQLite | Enforce keys, required columns, nonnegative counters, distinct membership endpoints and uniqueness under concurrency. |

Keep direction, phase and the upload mutation ID constrained because the
two partial unique indexes depend on them. A null mutation ID could bypass
uniqueness. Every v3 object needs a distinct physical generation. The
domain checks its UUID format, owner, digest and GC state.

For a new root, persist the requested `rootKind` in `blobs.kind` at reservation.
For an existing root, look up `blobs.kind` by ID and reject any conflicting
`rootKind`. Apply the same checks to HTTP, WebSocket and restore operations.
Enforce ciphertext bounds and validate progress against the declared number
of distinct children. Only clients can check the occurrence count inside
an encrypted manifest.

- Only `block` and `manifest` qualify as new roots. A page cannot be a root.
  Require the correct owner for v3 and the exact authorized previous root
  for legacy `whole` reuse. Tombstones have no root.
- Only a manifest can own membership rows. Children must be nonempty blocks
  or pages with the same owner entry. A page belongs to one manifest and
  occurs once. A block may have any number of incoming edges, including
  while directly referenced. Validate edges at declaration so publication
  stays bounded.
- The upload must match its authenticated caller, device, entry, mutation,
  base revision, content reference and ciphertext lengths. Reject a mismatch before
  changing quota, history or the cursor.

### Upload progress and publication

`transfers.root_id` pins a new or reused block or a fresh manifest.
Each `root_members` edge protects a distinct child
as soon as its declaration commits. Publication makes the new revision
available to readers. Existing revisions keep their own access rights.

For both root reservations and child declarations, distinguish new IDs
from reuse requests. Clients verify content key compatibility and plaintext
identity under section 3. In one transaction, check the vault, owner entry,
kind `block` and ciphertext length, then attach the session or edge. Accept
only confirmed blocks in `live` or still within `pending_delete` grace.
For the latter, restore `live` and clear the deadline in that transaction.
If reuse fails, replan with fresh IDs as needed. Never overwrite an
existing block or share a staged reservation between uploads.

1. **Reserve.** Check receipts and existing transfers before charging. Allow
   one active writer per root and per local vault and mutation. Resume an
   identical session. Reject conflicting plans and attempts to take over
   an abandoned root. Close expired sessions transactionally before reusing
   an active index slot. For a new block or manifest, reserve its bytes
   and start in `staged` with `missing_count = 1`. For a reused direct
   block, pin the existing generation with `missing_count = 0` and seal
   in the same transaction without charging. The one-writer limit applies
   to uploads rooted at that block. Other manifests can still reference it.
   The `whole` kind is read-only once v3 is active.
2. **Declare.** Skip this step for a block root. For a manifest, send
   distinct children sorted by kind then ID in consecutive pages of
   1 to 256 members, starting at zero. Require the first member
   to be a block. In one transaction reserve new objects, attach reused
   blocks, insert the edges, advance `next_page` and update the counters.
   `declared_members` counts distinct children. Add only new, unconfirmed
   reservations to `missing_count`. Reject gaps and cross-page duplicates.
   For a repeated page, compare the exact IDs, kinds and sizes with the
   stored declaration. Return the current missing IDs without changing
   counters, edges or quota.
3. **Store.** Write only a `staged` root or child reserved by this open
   session. A matching retry for a confirmed object returns its status
   without rewriting ciphertext. Reject mismatches. Pin the checksum on
   first PUT and perform storage I/O outside SQL. Verify kind, length and
   checksum. For a new block root, reserve before streaming the initial
   PUT body to storage. Resolve ambiguous PUTs before confirming.
   On the first confirmed `staged → live` transition for that generation,
   decrement the owning session's `missing_count` in the same transaction.
   Duplicate confirmations change nothing. Section 8 covers late completions.
4. **Seal.** Require a confirmed root, `declared_members = expected_members`
   and `missing_count = 0`. A manifest must have at least one declared
   block. A block root must have zero outgoing edges. Incoming edges
   impose no restriction. Freeze the root reference and its membership.
   For a new block root, mark the transfer `sealed` in the same transaction
   that confirms storage and decrements `missing_count`. Recheck the active
   session and generation before sealing, including during recovery.
   A failed or unresolved write cannot seal the transfer. Only the
   subsequent commit publishes the revision.
5. **Publish.** Check access and receipts as in section 5. For a new mutation,
   recheck write policy, base revision, lease and sealed state. Commit entry,
   history, root references, cursor, receipt and session completion atomically.
   Broadcast after commit. Sealing, publication and read renewal touch a
   bounded number of rows regardless of file size.

`declaration_page` records which HTTP request declared a child. The
encrypted manifest alone defines file order and repetitions. To resume,
return the root's status separately and seek by `(declaration_page, object_id)`
within that root.
Join the bounded page to `blobs` to distinguish staged and confirmed objects.
A client can requery a page after a lost PUT response. No per-child progress
rows need to be copied or removed at commit.

For each accepted content edit, compare the current and replacement root
kinds from the database in the publication transaction. When a live
`whole` root changes to `block` or `manifest`, capture the previous revision,
blob ID and encrypted metadata with reason `before_v3` and a null bucket.
This bypasses the five-minute automatic history bucket. Reference the
existing ciphertext and apply normal retention without charging it twice.
Roll back publication if the capture fails.

Restoring a v2 revision makes the next v3 edit eligible again, even within
the same five minutes. Each conversion protects its own source revision.
Use revision checks and mutation replay to avoid duplicate captures on
retries. An explicit restore or deletion keeps its existing `before_restore`
or `before_delete` reason and creates only one snapshot. New files, renames
and v3-to-v3 edits follow normal history rules. No per-entry flag or
history scan is needed.

The draft block envelope has a 4-byte header, 12-byte nonce and 16-byte
tag. Confirm these sizes with shared crypto vectors before enabling v3.
The fixed overhead reveals each plaintext block length. A direct block
stores 32 to 8,388,640 bytes. Only an empty file may use 32 bytes.
Manifest children of kind `block` store 33 to 8,388,640 bytes. Clients
check the minimum cut size for nonfinal occurrences. Each stored manifest
and page must exceed the nonce and tag size and fit in 128 KiB. Require
at least one distinct block per manifest, including when all records
repeat the same ID.

## 7. Quota and accounting

The proposed migration preserves `max_file_size_bytes`. Advertise the stored limit
as `maxFileSizeBytes` on connection and policy changes. The active v2 path
checks the entire encrypted object on upload and retry. Free allows 3 MB,
Starter 5 MB and Plus 100 MB per file. Self-hosted vaults use zero for
unlimited size. Report `file_too_large` separately from `quota_exceeded`
so clients can skip the affected file and continue syncing.

| Measure | Calculation |
| --- | --- |
| Logical length L | Plaintext bytes, including every repeated block in order |
| Vault usage U | Sum of blobs.size_bytes once per unique object ID, including reservations, history and pending or failed deletions |

Keep L in encrypted revision metadata, the encrypted manifest when present
and the local client database. Clients use L for progress, disk reservation
and final verification. Keep unknown v2 lengths unknown. The server accounts
for stored bytes only. Reserve exact ciphertext bytes including
framing, nonce and tag. Even an empty file consumes storage. Track database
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
Revisions 7 and 8 in section 3 each have L = 16 MiB.

| Event | Change | U in bytes |
| --- | ---: | ---: |
| Store M7 and A, B, C, D | +16,777,856 | 16,777,856 |
| Reserve M8 and X, sharing A, C, D | +4,194,848 | 20,972,704 |
| Retry and publish, retaining M7 | 0 | 20,972,704 |
| History expires during an active read | 0 | 20,972,704 |
| After release and grace, M7 deletion succeeds and B fails | −512 | 20,972,192 |
| Confirm B deletion on retry | −4,194,336 | 16,777,856 |
| Receive duplicate completion | 0 | 16,777,856 |

With a 20,000,000-byte limit, reserving M8 succeeds but adding X would
exceed the limit by 972,704 bytes. The M8 reservation remains charged until
cleanup. If a manifest references A three times, L includes three copies.
One membership row protects A and U includes its ciphertext once.
Publishing A as a root while M8 still references it also adds zero bytes.

## 8. Garbage collection

Use the [shared vault GC](../apps/api/src/server/engine/application/blobs/gc.ts)
for whole, block, manifest and page objects. Keep one `blob_gc` job,
one running pass per vault and one accounting path. Extend eligibility checks
with root leases, membership and unresolved writes. Dispatch storage requests
using the object's kind and physical key.

### Scheduling and quota pressure

- **Ordinary cleanup.** Wait for 30 seconds of vault inactivity. Recheck
  activity after asynchronous policy checks. Process up to 100 expired
  versions and 100 object candidates per pass. Yield for at least one second
  between scheduled passes. New activity defers subsequent passes. An open,
  silent socket alone does not postpone cleanup.
- **Quota pressure.** If a reservation exceeds available space but could fit
  within the vault limit, check for due cleanup or a running pass. With
  nothing to reclaim, return the normal quota result. Otherwise pause new
  sync data requests for that vault. Scheduled GC alone never pauses sync.

The coordinator owns the pause. Clients keep their existing HTTP requests
and WebSocket connections open. Heartbeats continue. Other vaults operate
independently. The server sends no GC messages or temporary rejection codes.

1. Release the failed reservation's transaction, object locks and place
   among active requests. Close admission before counting the remaining
   work. Concurrent quota failures share one pause and deadline.
2. Let admitted coordinator operations finish. Hold new uploads, download
   checks, entry queries, commits, restores and history purges. Allow cleanup
   callbacks to complete. A waiter never holds an object lock or transaction.
3. Once admitted work drains, recheck policy and usage. Join or run up to
   eight bounded passes, stopping once there is room or no eligible work.
   Pressure bypasses only the idle delay. Honor protection checks, grace
   periods and retry deadlines.
4. Reopen admission on completion, failure or **two seconds from the start
   of the pause**, including drain time. If draining times out, skip the
   pressure pass. A DELETE already dispatched may finish later. Keep its
   claim and charge until confirmed. Never extend the pause for a late
   arrival or start another pause behind the same slow DELETE.
5. Recheck access and current state on admission. Retry the triggering
   reservation once. Queued allocations check their own quota against
   confirmed usage without starting another pause for the same request.
   If space is still insufficient, return the usual `413 quota_exceeded`.

Access revocation and repair pauses take precedence when a request resumes.
On vault removal or shutdown, reject queued work and let admitted operations
and any outstanding deletion settle before releasing the database.

The current v2 coordinator sees staging and download authorization. The
storage streams run outside it and continue during the pause. The drain
covers coordinator operations only. In v3, apply admission per object
request, including the next block of an ongoing transfer. Allow in-flight
completions, cancellations, lease renewals and releases to proceed. The root lease,
membership and unresolved-write checks below protect the file between
requests and after a timeout. Never wait for the entire file to finish.

Inactivity alone never authorizes deletion. A history purge blocks new
reads and restores of that revision and schedules cleanup in one transaction.
Acknowledge the purge without waiting for storage deletion.

### Protection and state transitions

| Object | What protects it |
| --- | --- |
| `whole` or `manifest` | Current entry, unexpired history, active root upload or valid root read lease |
| `block` | Any of the root protections above **or** any incoming `root_members` edge, including an unpublished declaration |
| `page` | Its incoming `root_members` edge |
| Any object | Unresolved storage write to its physical key |

For a block, always check both direct references and incoming edges. Use
indexed lookups by ID in `entries`, `entry_versions`, `transfers` and
`root_members.object_id`. An edge protects the block until detached, even
while its manifest is being deleted. Outgoing edges do not keep an
unreferenced manifest alive.

Pin only the root for a transfer. Upload sessions expire after 24 hours
without progress. Read leases last 15 minutes. A valid reader can finish
after history expires, subject to access checks on each request. A new
read after expiry requires a current or retained revision.

For each direct block GET, the server creates a distinct `transfers` row
with `direction = 'read'`, `phase = 'open'` and a fresh internal transfer
ID. Keep that ID private. Reject client lease operations on block roots.
Concurrent streams pin the same block independently.

Keep the lease through the response body, including time spent waiting
for a slow client. The server renews it before expiry while streaming.
If renewal fails, stop the stream before protection lapses. On completion,
cancellation or error, stop storage I/O and close only that stream's lease
using the transaction below. Returning response headers leaves the lease
active. If the server crashes or cleanup fails, the persisted deadline
allows the expiry job to release the abandoned lease.

Use the same eligibility rules for replacement, cancellation, expiry, purge
and repair. Recheck inside the claim transaction, including after waiting
for a lock. Use the reverse membership index to check for other roots.
For v3, `live` means storage has confirmed the object. Read authorization
still requires a published revision or an existing valid lease.

| Transition | Rule |
| --- | --- |
| `staged → live` | Confirm the reservation's exact ciphertext and generation. Publication is a separate transaction. |
| `live → pending_delete` | When the last reference, edge or lease disappears, set `delete_after` and enqueue GC atomically. Start the proposed 30-minute v3 grace period once. |
| `pending_delete → live` | During grace, attach a validated direct upload pin or manifest edge to a confirmed block and clear its deadline atomically. |
| `pending_delete → deleting` | After grace, recheck protection and claim the object irreversibly. |
| `staged → deleting` | Claim an abandoned, unconfirmed v3 reservation only after its protections and outstanding I/O have cleared. |
| `deleting → row removed` | Require zero remaining edges and confirmed physical deletion or absence. Release the charge once. |

Keep legacy staging deadlines and warnings separate from v3 session expiry.
After the vault switches to v3, legacy objects keep their original keys
and remain read-only. Include outstanding legacy reservations in usage.

### Can GC grace cover direct block reads?

**Open question.** The current proposal keeps server-managed read leases.
Review whether the proposed 30-minute grace period is sufficient. Measure
the cost of inserting, closing and cleaning up a lease per GET during an
initial sync of many small files. Manifest and legacy reads are outside
this review.

The decision depends on verifying all three conditions on both server runtimes.

- Authorization checks a current or unexpired direct reference and captures
  the exact `live` storage generation in one transaction.
- Losing the last reference immediately after authorization still leaves
  the full grace period before physical deletion, even under quota pressure.
- Storage reads finish or are cancelled before grace can expire, counting
  from authorization and including queueing, stalls and slow clients.
  An 8 MiB size limit alone gives no time bound. Retries reauthorize.

### Bounded deletion and recovery

1. **Claim.** Set `deleting` and a durable, non-null `delete_after` in one
   transaction. Block new attachments, PUTs, reads and restores. Capture the
   object ID, exact physical key and storage generation. Whole keys have
   no generation.
2. **Detach.** For a deleting manifest, remove at most 100 membership rows
   across the pass, in primary-key order. In the same transaction, recheck
   each affected child, including direct block references and leases.
   Leave shared children protected. Schedule newly unreferenced children
   for their own grace period or staged cleanup.
   This also applies to an abandoned manifest whose PUT never finished.
   If edges remain, schedule continuation and skip the root's storage DELETE.
   After a restart, resume from the remaining rows. Other kinds skip this step.
3. **Delete.** Require a durable claim and no remaining incoming or outgoing
   edges. Persist the retry deadline and issue the exact key's DELETE outside SQL.
   Use the shared batch path and let unrelated sync operations continue.
4. **Settle.** For each confirmed deletion or absence, delete the row only
   when the ID, `deleting` state and storage generation still match. Subtract
   only bytes returned by that SQL DELETE in the same transaction. Repeated
   confirmations and stale generations release zero bytes. Keep failed or
   uncertain keys charged. Resume due retries after restart. On failure,
   apply exponential backoff only if the generation, state and previously
   observed deadline still match.

In section 3, expiring revision 1 leaves A protected by M2. When M2
loses its last reference and GC detaches its edges, A can enter grace.
Revision 3 still references B directly, even if M2 held its last incoming
edge. A read lease or an upload that pins B as its root would also keep B
alive. If GC claims a block first, both forms of reuse must fail.

Serialize PUTs per physical key and set `io_until` before writing. A timeout
triggers reconciliation. It cannot prove that a write has stopped. Match
completion to the original session, reservation and generation. Reject
late publication after cancellation or a deletion claim. Keep unresolved
writes protected across restarts and reconcile them before deletion.
Never reuse a physical generation.

### Expiry and purge

Use `maintenance_jobs` to schedule the earliest deadline for each job.
Expire sessions and receipts in indexed batches of up to 100 rows.
For sessions, query one phase at a time using `WHERE phase = ? AND
expires_at <= ? ORDER BY expires_at, transfer_id LIMIT 100`. Reschedule
remaining work. The HTTP declaration limit of 256 is independent of GC.

- When a revision changes root, acquires a history reference or is deleted,
  apply all reference changes before rechecking the displaced root in the
  same transaction. When history expires, recheck affected roots and
  enqueue eligible ones in the transaction that removes those versions.
- On cancellation, lease release or expiry, close the session and recheck
  the root in one transaction. On publication the entry takes over protection
  from the upload session. Mark closed and committed sessions due for cleanup
  immediately. Remove only the session row. Membership stays with the root
  until GC detaches it.
- Delete expired receipts using their expiry index. No file lookup is needed.

For full vault deletion, persist the access revocation, stop new work, drain
I/O and confirm removal of the vault's storage prefix. Keep the vault blocked
across restarts. Clear rows in dependency order with foreign keys enabled.

1. Remove `transfers` and `mutation_receipts`.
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
block, complete length and file digest. Journal operation, content reference,
paths, expected local and remote versions, recovery phase and verified
contiguous offset. Keep plaintext out of the sync database and retry queue.

For an interrupted block root download, discard the incomplete ciphertext
and retry the GET from the beginning with fresh authorization. If the
revision is no longer available, reconcile and leave the local file intact.
For a manifest, validate the staged prefix and rebuild hash state before
continuing. Restart safely if validation or truncation is unavailable.
Recheck path ownership, revisions, attachment,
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
- **Inbox** keeps the latest revision, path, content reference, deletion flag,
  earliest unresolved sequence, path dependencies and deferral reason per entry.
  Preserve the original edit base across newer arrivals.
- **Applied cursor A** equals R when settled, otherwise the lesser of R and
  the earliest unresolved sequence minus one. Never advance it from the
  largest push acknowledgement. Reinclude files by ID and dependent paths.

If video 41 stalls and note 42 succeeds, persist R = 42 and A = 40. Resume
the video locally and query beyond 42 on reconnect. Advance A to 42 after
installation. An explicit remote-only policy can settle metadata without
claiming installation.

A million 1 MB files need a million direct blocks before history. A thousand
1 GB files at a 4 MiB mean need roughly 239,000 blocks plus manifests and any
pages. Model item count, version churn and retained bytes independently.

### Per-vault database capacity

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
and history workload that fit the vault database.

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

**Upload.** FastCDC needs a stream of local plaintext before encryption.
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

### TODO before enabling v3 writes

- [ ] Deploy the server that returns `apiVersion` in `hello_ack` before
  releasing clients that require it. At v3 launch, set the shared Rust
  `MIN_SUPPORTED_API_VERSION` to the first compatible v3 server release.
- [ ] Set each `minClientVersion` entry in
  [metadata.json](../apps/api/metadata.json) to that client's first
  v3-capable release. Keep it fixed across compatible deployments.
- [ ] Require client information in `hello` before enabling v3 writes.
  Revalidate or close pre-transition sessions with no recorded client.
  Verify [release checks](#release-checks-during-sync) at initial hello,
  on reconnect and on wake after changing each minimum independently.
- [ ] Enforce the vault's protocol policy on HTTP and WebSocket operations,
  including sessions already open at activation. Keep the legacy HTTP
  endpoint and `apiMajor` until older plugins no longer rely on them for
  update notices. Revisit the `plugin-version` module name and move the
  shared sync policy when retiring the legacy HTTP route.

### Rollout sequence

1. In the implementation PR, freeze message contracts, content references,
   cryptographic vectors and error handling. Add v3 protection checks
   to the shared server GC. Ship the GC changes and v3 support together, with v2 defaults.
   Verify migrations, storage, transfers and receipts with a test client
   before enabling v3 for any production vault.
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
Measure memory and throughput on devices before activation.

The following checks belong to the implementation PR. Use synthetic
metadata, bounded fixtures and simulated storage responses on Cloudflare
and Node. A physical 1 TB test vault is unnecessary.

- Upgrade populated 0009 databases using the bundled and filesystem
  migrations. Verify the three new tables, v2 defaults, unchanged keys,
  preserved limits and counters, and ordered purge with foreign keys enabled.
- Trace a block root upload on established connections. Require one
  transfer PUT and one WebSocket commit round trip, matching v2. Count
  one storage PUT for a new block and zero for reuse. Test an empty file,
  a small note and an 8 MiB root. Confirm manifests still require explicit
  sealing and that one commit can batch both root kinds.
- Trace a direct block download with known revision metadata. Require one
  client GET, no lease requests and one storage GET on a cache miss. Cover
  empty files, small notes and 8 MiB blocks. Verify that a manifest root
  and its children still require a valid device lease.
- Stream the same block twice while its last history reference expires.
  Cancel one GET and verify the other remains protected through renewal
  and final body delivery. Reject a new GET for the expired revision.
  Test storage failure, failed renewal, crash recovery and duplicate
  release. Check that GC reconsiders the block after the last lease ends.
- Lose the block PUT response before and after sealing. Retry across a
  restart, reject changed metadata or checksums and verify one reservation
  and one charge. Interrupt the body or cancel during storage I/O and
  verify that no incomplete transfer can seal or publish.
- Verify empty input produces a 32-byte authenticated block and deletion
  produces no root. Reject empty children, one-record manifests, page
  roots, non-manifest parents, mismatched root kinds and v2 access to v3
  objects. Accept repeated records with one distinct block.
- Exercise root kinds, envelope bounds, ownership, duplicate reservations,
  negative counters and incomplete seals. Reject cross-entry reuse and
  verify that a child cannot be read directly without root authorization.
- Round-trip `contentRef` through upload, journal replay, history and
  restore. Change only `rootKind` while preserving `rootId`. Verify that
  the server rejects a mismatch with `blobs.kind` and clients reject
  a mismatch with the authenticated revision before decoding the root.
- Exercise `block → manifest → block` with a preserved cut and with a
  changed EOF cut. Verify unchanged blocks keep the same ID, ciphertext,
  generation and charge. Check that a reused direct block needs no PUT
  to storage. Verify the same block vector as a root and a manifest child.
- Resume after a lost declaration or PUT response. Replay a page and a
  confirmation, reject cross-page duplicates and verify that reused blocks
  never increase `missing_count`. Confirm a block root has no outgoing edges
  and that publishing or closing a session preserves all incoming edges.
- Drop the last direct reference and last manifest edge in both orders.
  Repeat with history, a read lease, a cancelled upload and an unpublished
  declaration. Race both forms of reuse against a GC claim during cleanup.
  Verify the winning attachment prevents deletion or the winning claim
  rejects reuse. Release the charge exactly once after final deletion.
- Interrupt deletion after the first 100 edges of a larger manifest. Restart
  and verify that the root survives until all edges are detached, shared
  blocks survive and unshared children are scheduled exactly once.
  Repeat with a cancelled upload whose root PUT never completed.
- Exercise read renewal across history expiry, unresolved PUTs after a
  restart, partial deletion, duplicate success and stale failures after
  generation changes. Check both the physical keys and charged bytes.
- Verify idle deferral and a shared two-second limit across drain and
  cleanup. Exercise concurrent reservations, delayed storage, access changes
  while queued, vault removal, heartbeat delivery and independent vaults.
  Confirm that a transfer can finish its current block, wait on the next
  and resume without replaying the file. Check query plans for page resume,
  reverse membership, phase expiry and early and late cursor pages.

Before release, verify empty files, the first cut and exact window boundary,
prefix insertions, repeated blocks, corruption, interrupted transfers,
concurrent edits, restore, quota and GC races. Verify one capture per
conversion, including a new edit after v2 restore. Test duplicate requests
and rollback on capture failure. Check restore replay after history expiry,
stale deletion after ID reuse and metadata capacity rejection. Verify that
clients reject mismatched revision and manifest key versions, never reuse
blocks across content key changes and can restore old content after rotation.
Test mobile download on a host without bounded local reads, with separate
cases for new and occupied paths. Measure peak RSS and note
latency under load on real devices. Production v3 and R2 integration remain
untested. The Plus vault quota remains 5 GB. A 1 TB vault requires a
larger quota or self-hosting. Budget separately for history, metadata,
reservations and installation space.

See [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md).

## Appendix. Vault database migration

This SQL is a design draft against the current 0009 schema. The follow-up
PR will package it for both runtimes. Retain the existing `(state, delete_after)`
index. Membership foreign keys protect roots and children until detachment.
Validate leases transactionally because expired session rows may outlive
objects. See section 6 for cross-row invariants.
Use a separate Drizzle statement breakpoint for each statement when packaging
the migration. Measure upgrade time on populated vaults before deployment.
New CHECK constraints and indexes can scan existing rows. Keep foreign keys
enabled and verify the legacy usage counter and object keys after upgrade.

```sql
ALTER TABLE blobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'whole'
    CHECK (kind IN ('whole', 'block', 'manifest', 'page'));
ALTER TABLE blobs ADD COLUMN owner_entry_id BLOB;
ALTER TABLE blobs ADD COLUMN cipher_sha256 BLOB;
ALTER TABLE blobs ADD COLUMN io_until INTEGER;
ALTER TABLE blobs ADD COLUMN storage_generation BLOB
    CHECK ((kind = 'whole' AND storage_generation IS NULL) OR
           (kind <> 'whole' AND typeof(storage_generation) = 'blob' AND length(storage_generation) = 16 AND size_bytes >= 0));
CREATE UNIQUE INDEX idx_storage_generation ON blobs(storage_generation)
    WHERE storage_generation IS NOT NULL;
ALTER TABLE coordinator_state ADD COLUMN min_reader_version INTEGER NOT NULL DEFAULT 2;
ALTER TABLE coordinator_state ADD COLUMN write_version INTEGER NOT NULL DEFAULT 2;
ALTER TABLE coordinator_state ADD COLUMN writes_paused INTEGER NOT NULL DEFAULT 0
    CHECK (writes_paused IN (0,1));
ALTER TABLE coordinator_state ADD COLUMN usage_epoch INTEGER NOT NULL DEFAULT 0
    CHECK (usage_epoch >= 0);

CREATE TABLE root_members (
    root_id BLOB NOT NULL REFERENCES blobs(blob_id),
    object_id BLOB NOT NULL REFERENCES blobs(blob_id),
    declaration_page INTEGER NOT NULL CHECK (declaration_page >= 0),
    PRIMARY KEY (root_id, object_id),
    CHECK (root_id <> object_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_members_object ON root_members(object_id, root_id);
CREATE INDEX idx_members_page ON root_members(root_id, declaration_page, object_id);

CREATE TABLE transfers (
    transfer_id BLOB PRIMARY KEY NOT NULL CHECK (length(transfer_id) = 16),
    direction TEXT NOT NULL CHECK (direction IN ('upload','read')),
    user_id TEXT NOT NULL, local_vault_id BLOB NOT NULL, entry_id BLOB NOT NULL,
    root_id BLOB NOT NULL, mutation_id BLOB, base_revision INTEGER,
    request_hash BLOB,
    phase TEXT NOT NULL CHECK (phase IN ('open','sealed','committed','closed')),
    expires_at INTEGER NOT NULL, next_page INTEGER NOT NULL DEFAULT 0,
    expected_members INTEGER, declared_members INTEGER NOT NULL DEFAULT 0,
    missing_count INTEGER NOT NULL DEFAULT 0,
    CHECK (direction <> 'upload' OR
           (mutation_id IS NOT NULL AND request_hash IS NOT NULL AND length(request_hash) = 32)),
    CHECK (base_revision >= 0 AND expected_members >= 0),
    CHECK (expires_at >= 0 AND next_page >= 0 AND declared_members >= 0 AND missing_count >= 0)
) STRICT;
CREATE INDEX idx_transfer_ttl ON transfers(phase, expires_at, transfer_id);
CREATE INDEX idx_transfer_root ON transfers(root_id, phase, expires_at);
CREATE UNIQUE INDEX idx_one_writer ON transfers(root_id)
    WHERE direction = 'upload' AND phase IN ('open','sealed');
CREATE UNIQUE INDEX idx_active_upload_mutation ON transfers(local_vault_id, mutation_id)
    WHERE direction = 'upload' AND phase IN ('open','sealed');

CREATE TABLE mutation_receipts (
    local_vault_id BLOB NOT NULL, mutation_id BLOB NOT NULL,
    user_id TEXT NOT NULL, entry_id BLOB NOT NULL,
    request_hash BLOB NOT NULL CHECK (length(request_hash) = 32),
    restore_source_revision INTEGER CHECK (restore_source_revision > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    cursor INTEGER NOT NULL CHECK (cursor > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    PRIMARY KEY (local_vault_id, mutation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_receipt_expiry ON mutation_receipts(expires_at);
```
