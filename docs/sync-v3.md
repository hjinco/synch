# Synch v3 sync design

**Proposal · Updated 2026-12-14** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.
Production currently writes v2. Implement and test the complete v3 server
in isolation before the [production cutover](#rollout-sequence).

**At launch, every vault writes only v3. The plugin and CLI read both v2 and v3.**
Each server deployment switches all its vaults together, including idle vaults
and vaults created before launch that have never synced. The first v3 clients
and servers [require compatible releases](#release-checks-during-sync) on
both sides. The [v3 download API](#download-by-root-kind) serves existing
v2 files and history in place.

Every new or edited file uses the same v3 block format.
Partition plaintext with FastCDC 2020 using fixed 1/4/8 MiB minimum, target
and maximum sizes. Reference the block directly when there is one cut.
For two or more occurrences, reference a manifest that orders the blocks.

| Root kind | When to use it | How to read it |
| --- | --- | --- |
| `block` | One block, including an authenticated zero-length block for an empty file | Decrypt the block as the file |
| `manifest` | Two or more block occurrences | Read Manifest v1, any index pages and the blocks in order |
| `whole` | Existing v2 ciphertext, read-only | Decode the original v2 ciphertext |

The root kind selects the decoder. **v3 uses hierarchical membership from
the first release.** Count block occurrences before deduplication.

```text
1 occurrence       block
2–256              manifest → blocks
257–1,048,576      manifest → pages → blocks
```

Each arrow represents direct membership. A paged manifest stores only
page edges. Multiple manifests of the same entry can [share a page](#page-format-and-compatibility)
and all its block edges. A block can also serve as a direct root. This
is a directed acyclic graph with at most two hops. Each shared object
keeps one ciphertext, storage key and quota charge.

All plans drop the per-file size limit at launch. Vault quotas and
format bounds still apply. A 1 TB vault is a design target. Bound active
buffers independently of file size and bound work per change independently
of vault size. Validate with representative files, synthetic metadata and
accounting models.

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
in a file. All readers and servers support shared pages from the first v3
release. The first writer creates fresh pages for each new paged
manifest, even when it reuses every block on a page. Use distinct page
IDs within a manifest. Persist those IDs for retries of the same upload.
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
Keep it in the encrypted root. The server separately checks ciphertext
checksums. Generate random page IDs independently of the digest.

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

Clients enforce key compatibility on reuse and resume. The server checks
entry ownership and storage integrity. It cannot verify which key encrypted
a block or page. The metadata envelope header can reveal its key version. The
content key version stays out of object rows, storage keys and transfer
fields. Sizes, timing, opaque IDs, root kinds, membership and reuse remain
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

At launch, set `minClientVersion["obsidian-plugin"]` and
`minClientVersion.cli` in [metadata.json](../apps/api/metadata.json)
to the first published v3 release of each client. Apply these independent
minimums on Cloudflare and self-hosted servers. The plugin and CLI require
the first server release that serves the v3 protocol in production.
Keep earlier releases that only test v3 internally below that minimum.

The plugin and CLI send their installed version in the first `hello` on
every sync WebSocket, including reconnects and isolated history sessions.
They do not call HTTP `version-check` at startup or before sync. Sign-in,
ordinary HTTP requests and sync token issuance and renewal are independent
of this check. This example uses an illustrative version and omits
[capabilities](#protocol-capabilities) for brevity.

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
   `minClientVersion` entry for `obsidian-plugin` or `cli`. Until hello
   succeeds, accept only `hello` and heartbeats.
2. At v3 launch, reject clients below the minimum and clients missing
   `clientType` or `clientVersion`. Close with code `4406` and reason
   `update_required` before sending `hello_ack`. Otherwise store the
   client type, version and validated capabilities in the socket session.
   Preserve these fields across reauthentication and subscription changes.
   Include the server release from `metadata.json` as `apiVersion` in `hello_ack`.
3. The [shared Rust runtime](../crates/sync-runtime/src/realtime/version.rs)
   defines `MIN_SUPPORTED_API_VERSION` for both the plugin and CLI. Keep it
   at `None` until v3 so older servers may omit `apiVersion`. This does
   not affect the server's minimum client check. Once enabled, compare
   `apiVersion` against the minimum using `YYYY.MM.DD[.N]` by date
   and numeric build, with the unsuffixed release first. A missing,
   malformed or older release stops sync with `server_update_required`.
   Prompt for a server update and stop automatic retries.
4. When enforcing the new minimums, recheck open sessions before
   accepting further sync operations. On wake the Durable Object repeats
   checks for restored sessions. Close outdated sessions and those
   missing a client identity or required capabilities with `4406`.
5. On `4406`, stop automatic retries, preserve local state and prompt
   for a client update. The code alone is sufficient. If the close
   frame is lost, normal reconnection repeats the check in `hello`.

Until the v3 release checks take effect, legacy plugins may omit both
fields together and existing attachments may lack a client identity. Keep
`GET /v1/obsidian-plugin/version-check` and its `apiMajor: 1` field
for those plugins. A claimed version is a compatibility hint. Vault
safety still depends on enforcing the protocol capabilities below.

### Protocol capabilities

Keep the `synch.v1` WebSocket subprotocol. In `hello`, require support for
reading `whole`, `block` and `manifest`, including inline and paged
membership, and for writing v3. Reject missing or insufficient capabilities
with `4406` before `hello_ack`. The server returns object limits in
`hello_ack`. Refresh limits on reconnect and on `policy_updated`.
The write format is fixed by the protocol. No vault negotiates or stores
a reader or writer version.

Enforce access, [sync pauses](#pausing-sync) and the v3 request format on
HTTP and WebSocket operations, including queued requests. Recheck access
and the mutation in the publication transaction. Record offline edits
locally and [reconcile pending v2 work](#upgrading-a-device-with-pending-work)
before dispatch. Never retry a failed v3 operation using v2.

### Content references and transfers

Return `contentRef = { rootKind, rootId }` in `list_entry_states` and
`list_entry_versions` results. Use the same reference in `commit_mutations`.
The kind identifies the content format.
`whole` uses v2, while `block` and `manifest` use v3. A new upload also
supplies `transferId`. Deletion uses a null reference.

At cutover, enforce these rules at both the transport and coordinator
boundaries. A successful `hello` alone cannot authorize a write.
HTTP paths in both tables are relative to `/v1/vaults/{vaultId}`.

| Legacy operation | Behavior after cutover |
| --- | --- |
| [`/blobs/{blobId}`](../apps/api/src/server/modules/sync/transfer/routes.ts) | Remove both GET and PUT. Disable new [internal staging](../apps/api/src/server/modules/sync/http/routes.ts) and use the v3 object GET for all downloads. |
| [`commit_mutations`](../apps/api/src/server/modules/sync/websocket/requests.ts) | Accept only the v3 schema, including for renames and deletes. Reject legacy `blobId` payloads and batches mixing v2 and v3 before applying any item. |
| [`restore_entry_version` and `restore_entry_versions`](../apps/api/src/server/modules/sync/websocket/control-message-handler.ts) | Reject both legacy messages. Send restores through v3 `commit_mutations` with a mutation ID and source version ID per restore. |

Report only the root's stored ciphertext size in cleartext. Clients read
the file length from authenticated, encrypted revision metadata before
planning a download. A manifest's stored size cannot predict the assembled
file size. After publication, `cursor_advanced` signals peers to call
`list_entry_states`. Keep membership pages and file bytes on HTTP.

| Request | Effect |
| --- | --- |
| `PUT /transfers/{t}` | Create or resume a transfer. Seal a block root in this request or open a manifest upload |
| `PUT /transfers/{t}/members/{parentId}/{batch}` | Declare up to 256 direct children of the root or a new page and return missing IDs |
| `PUT /transfers/{t}/objects/{id}` | Store a reserved object after validating its path, ciphertext length and checksum |
| `GET /transfers/{t}?parentId=…&after=…` | Return transfer and root status plus a bounded batch of the selected parent's children |
| `POST /transfers/{t}/renew` | Extend a valid session |
| `POST /transfers/{t}/seal` | Seal a complete manifest upload and freeze its membership |
| `DELETE /transfers/{t}` | Close the unpublished upload and release its root lease |
| `PUT /roots/{r}/reads/{id}` | Acquire or renew a device read lease for a manifest root |
| `GET /roots/{r}/objects/{id}` | Stream a `whole`, `block` or `manifest` root with `id = r`, or an authorized descendant of a manifest. Supply `pageId` for a block reached through a page |
| `GET /roots/{r}/members?parentId=…&after=…` | List direct children of the leased root or one of its pages |
| `DELETE /roots/{r}/reads/{id}` | Release a manifest read lease |

### Upload by root kind

Generate and journal `transferId` on the client before the first request.
Send `entryId`, `mutationId`, `baseRevision`, `contentRef`, `rootCipherBytes`,
`memberKind`, `expectedMembers` and `reuseRoot` in the headers of `PUT /transfers/{t}`.
At reservation, store a SHA-256 fingerprint of `transferId`, these canonical
fields and the supplied ciphertext checksum, if any, in `transfers.request_hash`.
Check user, vault, device, access and fingerprint on retries.

**Block root.** Match v2's two sequential client round trips for an
ordinary upload on established connections, excluding retries.

```text
HTTP PUT /transfers/{t}   → reserve, store and seal  → sealed
WS   commit_mutations     → publish                  → commit acknowledgement
```

Omit `memberKind` and set `expectedMembers = 0`. For a new block, include
the ciphertext SHA-256 in the headers and stream the encrypted block as
the request body. Even an empty file sends its authenticated envelope.
Set `reuseRoot = true` only to reference a confirmed block by ID. Omit
the body in that case.
The server pins and seals the reused block without a storage PUT.
Return `sealed` only after the section 6 checks succeed. Proceed directly
to commit without a status query, separate object PUT or seal request.

**Manifest root.** Begin with a bodyless PUT for a fresh root. Set
`memberKind` and `expectedMembers` from its direct children only.

| Parent | Child kind | Expected distinct children |
| --- | --- | ---: |
| Inline manifest | `block` | 1–256 |
| Paged manifest | `page` | 1–1,024 |
| New page | `block` | 1–1,024 |

Declare root children first. Each child carries its ID, kind, ciphertext
length and new or reuse intent. Include `pageMembers` for a new page,
counting distinct block IDs on that page. Declare its blocks under that
page ID. An inline root has no page declarations. A paged root has no
direct block declarations. For compatibility with future writers, servers
also accept references to confirmed pages with reuse metadata and no
new child declarations. Their membership is immutable.

Upload missing blocks, then each new page once its blocks are confirmed.
Supply `pageId` on a paged block PUT to identify a declaring page. Store
the new manifest and call `POST /transfers/{t}/seal` before commit. A page
needs no separate transfer, seal request or WebSocket mutation.

Plan the manifest before opening the transfer. The first scan determines
the distinct IDs, declaration order, exact root size and file digest.
Make a second sequential pass over the source. Check source identity,
block lengths and hashes against the plan. Upload only missing blocks.
Revalidate the source before commit. Cancel an unpublished plan if the
source changes.

Sending blocks during the first scan would require a different contract.
The initial request could no longer pin final counts and size, and later
IDs could sort before an acknowledged declaration. Such a protocol must
define replay order, final reservations and cleanup when input changes
or quota runs out before EOF. Keep the fixed plan for the initial release.

Use one storage PUT per new object. [R2](https://developers.cloudflare.com/r2/objects/upload-objects/#part-size-limits)
and [S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)
multipart minimums would constrain small nonfinal parts.

### Upload retry and commit

If the block PUT response is lost, query the transfer by ID. Commit a
sealed transfer directly. For an open transfer, let the server reconcile
outstanding writes. Resend the original PUT with identical ciphertext
only if the block is still missing. If an authorized lookup confirms
no transfer and the journal shows no commit was sent, retry the original PUT.
A generic 404 or an access error cannot establish absence. A matching
retry of a sealed transfer returns its status without charging, storing
or sealing again. If the commit response is lost, replay the original
mutation for receipt lookup.

Persist block offsets, lengths and hashes incrementally. Keep unacknowledged
ciphertext in a bounded cache. Resolve lost responses from server state first.
If ciphertext is lost, resolve any ambiguous commit before restarting an
unpublished plan with a new mutation ID and fresh IDs for newly encrypted
objects. Reuse verified, confirmed blocks in the new session and create
fresh pages for the replacement manifest.
If any block ID changes, rebuild its containing pages and the root before
sealing revision metadata. If only a page ID changes, rebuild the root.
Never change a declaration in place on retry.

On resume, query the transfer with `parentId` omitted for the root.
When the selected parent is a page, require a direct root edge with
`created_here = 1` for both status and declaration replay. Follow the journal
into unfinished pages only.
Each response identifies creation versus reuse, child state and the next
batch number for that parent. Scope cursors to the transfer and parent.
Skip confirmed pages and deduplicate missing block PUTs across pages.
Resolve an uncertain page PUT before retrying it with identical bytes.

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

Store the SHA-256 of the canonical mutation fields, excluding the transport
`requestId`, in `mutation_receipts.request_hash`. In the same transaction,
copy the sealed transfer's `request_hash` into `upload_request_hash`.
Leave it null for mutations without a transfer.

When creating a transfer, check access and caller identity,
then look up the receipt by local vault and mutation ID before reserving bytes.
If an unexpired receipt exists, require the same entry and a matching
non-null `upload_request_hash`.
Return `receipt` on a match and reject a mismatch without touching storage.
This check survives transfer cleanup. Commit replay always compares the
mutation hash, including for metadata-only operations.

As an initial policy, retain successful receipts for 24 hours
from commit, independent of upload and history expiry. Retries do not
extend retention. After expiry, fetch the current revision and reconcile
with the journal before retrying. An absent receipt cannot prove failure.
Never rebase an ambiguous restore automatically. A receipt holds no object
pin and does not authorize a download.

### Download by root kind

Use `GET /roots/{r}/objects/{id}` for every ciphertext download, including
history. Set `r` to the revision's `contentRef.rootId`. After
[authenticating the revision](#e2ee), the client uses `rootKind` to
select the lease procedure and decoder. The server checks the stored
`blobs.kind` before serving the object. Matching path IDs alone do not
authorize a direct read.

For every root kind, verify the requested entry, revision and root at
lease acquisition. Look up the current revision by entry ID. For a
historical read, seek `entry_versions` by `(entry_id, source_revision, blob_id)`
and require `expires_at > now`. Use an existence check. Several captures
can describe the same revision, and another revision of the same block
cannot authorize the requested one.

**Direct roots (`whole` and `block`).** With revision metadata available,
one client GET returns the ciphertext and requires one storage GET on a
cache miss. The server manages the [read lease](#direct-read-leases)
for the lifetime of the response. The client sends no lease requests.

```text
GET /roots/{r}/objects/{r}  → authorize and pin → stream ciphertext → release
```

Send the entry ID and requested revision with the GET. Require matching
path IDs and reject any `pageId`. In one transaction, verify access to
the exact current or retained revision, require it to reference the root
directly, apply the checks below and acquire the server lease. Open the
storage stream only after the transaction commits.

- `whole` — Accept `live` or `pending_delete` under the
  [legacy history rules](#legacy-history-and-leases). Stream the original
  ciphertext from its existing key. The client uses the [v2 decoder](#legacy-reads).
- `block` — Require a live block owned by the entry. A manifest edge
  alone never grants direct access to a block.

**Manifest root.** Only manifests need a device lease across requests.
Acquire it for the requested revision before fetching the manifest.
Use it for the manifest itself, membership queries and all descendant reads.
In one transaction check the caller, lease, entry, live generations and
the exact path under the leased root M.

| Request | Required path |
| --- | --- |
| Read M or list its direct children | Leased manifest M |
| Read inline block B | M → B |
| Read page P or list its blocks | M → P |
| Read paged block B with `pageId=P` | M → P and P → B |

Use one indexed lookup per edge. Reject a missing or extraneous page ID.
A shared page grants no access to its other parents or their siblings.
Bind membership cursors to the root and parent. Verify each direct set
under section 3. Renew before expiry and release on completion, failure
or cancellation.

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
Retries and reuse preserve the generation of each block or page. A new
allocation after row removal gets a fresh generation, so a delayed DELETE
targets only the old physical key.
This also avoids reissuing a sequence after database recovery.

### UUID storage in SQLite

Store UUIDs and their references as 16 bytes
in canonical UUID byte order. Use a shared Drizzle codec on both runtimes.
Application code uses lowercase, hyphenated strings. Keep that representation
in HTTP paths, WebSocket messages and physical object keys wherever those
identifiers appear. Bind binary values in raw SQL, including lookup keys.

| Column | Representation and lifetime |
| --- | --- |
| `blobs.storage_generation` | Unique UUIDv4 per physical v3 allocation. Null for legacy objects. |
| `blobs.staged_root_generation` | Generation of the reserving upload root while a v3 object is staged. Clear on confirmation. |
| `transfers.transfer_id` | One UUID per upload session or read lease. |

Better Auth user IDs remain TEXT. Digests and request hashes remain 32-byte values.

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
visibility in SQLite. On disk, reserve `.v3/` to avoid colliding with a
legacy file named `v3`. Use direct lookups for ordinary sync, quota and GC.

### Schema responsibilities

Keep seven application tables and add three. Exclude Drizzle's migration
journal from this count. Both runtimes use the same SQL and invariants.

| Tables | Change and responsibility |
| --- | --- |
| `entries`, `entry_versions` | Keep existing columns. Index retained revisions for exact reads and use `blob_id` to look up the root kind. |
| `blobs` | Extend the existing inventory with object kind, ownership, generation, integrity and GC state. |
| `coordinator_state` | Add the usage epoch for quota accounting. |
| `maintenance_jobs`, `local_vault_connections`, `sync_access_revocations` | Keep existing tables. Schedule expiry and GC through the shared scheduler. |
| `object_members` | One row per direct parent and distinct child. Shared pages own one immutable set of block edges across all parents. |
| `transfers` | Pin one root per upload, manifest device lease or server-managed GET of a `whole` or `block` root. Keep upload progress counters on the session. |
| `mutation_receipts` | Retain commit results and separate mutation and upload fingerprints after transfer cleanup. |

### Validation and transaction boundaries

| Layer | Responsibility |
| --- | --- |
| HTTP and WebSocket | Parse the wire format and reject malformed requests. |
| Domain | Validate object metadata, root kind, transfer progress, seal prerequisites and permitted v3 mutations. |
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
- Allow only inline manifest → nonempty block, paged manifest → page and
  page → nonempty block. Enforce the root's declared child kind throughout
  the upload. Reject mixed roots, nested pages, self-edges, other parent
  kinds and cross-entry edges. These rules bound depth without recursion.
  Both pages and blocks may have multiple parents. Only a block may also
  serve as a direct file root.
- The upload must match its authenticated caller, device, entry, mutation,
  base revision, content reference and ciphertext lengths. Reject a mismatch before
  changing quota, history or the cursor.

### Upload progress and publication

`transfers.root_id` pins a new or reused block or a fresh manifest.
Each `object_members` edge protects a distinct child
as soon as its declaration commits. Publication makes the new revision
available to readers. Existing revisions keep their own access rights.

Allow reuse of a `block` as a root or child and a `page` only as a child.
Clients verify content key compatibility and plaintext identity under
section 3. In one transaction, check the vault, owner entry, declared kind
and ciphertext length, then attach the session or edge. Accept only
confirmed objects in `live` or still within `pending_delete` grace.
For the latter, restore `live` and clear the deadline in that transaction.
If reuse fails, reject the reservation or declaration. Resolve the prior
transfer and replan with fresh IDs as in section 5. Never overwrite a
confirmed object or share a staged reservation between uploads.

1. **Reserve.** Check receipts and existing transfers before charging. Allow
   one active writer per root and per local vault and mutation. Resume an
   identical session. Reject conflicting plans and attempts to take over
   an abandoned root. Close expired sessions transactionally before reusing
   an active index slot. For a new block or manifest, reserve its bytes
   and start in `staged` with `missing_count = 1`. Stamp every new staged
   object, including the root, with the root's storage generation in
   `staged_root_generation`. Each child keeps its own physical generation.
   For a reused direct block, pin the existing generation, set
   `missing_count = 0` and seal in the same transaction without charging.
   The one-writer limit applies
   to uploads rooted at that block. Other manifests can still reference it.
   The `whole` kind is read-only.
2. **Declare.** Skip for a block root. Accept new edges only on the open
   transfer's fresh manifest or a staged page created directly under it.
   Record `pageMembers` in `blobs.page_members` at page reservation.
   Never extend a reused or confirmed page. In one transaction reserve new
   objects, attach existing children, insert edges and update counters.
   `declared_members` counts root edges only. `missing_count` counts all
   distinct unconfirmed allocations of this transfer, including the root,
   new pages and new blocks. Edges themselves never increment that count.
3. **Store.** Write only a `staged` root or child reserved by this open
   session. Check the declared path and staged root generation. Before a
   page PUT, require exactly `page_members` direct edges, all to confirmed
   live blocks. Check at most 1,024 edges for that page. Reject early PUTs
   without changing state. A matching retry for a confirmed object returns
   its status without rewriting ciphertext. Reject mismatches. Pin the checksum on
   first PUT and [schedule recovery](#unresolved-put-recovery) before
   performing storage I/O outside SQL. Verify kind, length and
   checksum. For a new block root, reserve before streaming the initial
   PUT body to storage. Resolve ambiguous PUTs before confirming.
   On the first confirmed `staged → live` transition for that generation,
   clear `io_until` and `staged_root_generation`, freeze any page's outgoing edges and
   decrement the owning session's `missing_count` in the same transaction.
   Recheck the open transfer and exact generations on confirmation.
   A live page therefore has complete, immutable membership. Duplicate
   confirmations change nothing. Section 8 covers late completions.
4. **Seal.** Require a confirmed root, `declared_members = expected_members`
   and `missing_count = 0`. A manifest requires at least one direct child
   of the declared kind. A paged root can seal entirely from reused pages.
   Validate counters without walking descendants. A block root must have
   zero outgoing edges. Incoming edges impose no restriction. Freeze the
   root reference and its membership.
   For a new block root, mark the transfer `sealed` in the same transaction
   that confirms storage and decrements `missing_count`. Recheck the active
   session and generation before sealing, including during recovery.
   A failed or unresolved write cannot seal the transfer. Only the
   subsequent commit publishes the revision.
5. **Publish.** Check access and receipts as in section 5. For a new mutation,
   recheck the sync pause, v3 mutation rules and base revision. Require
   a valid lease and sealed transfer for uploaded content.
   For [operations without a transfer](#v3-write-paths),
   validate the current or historical reference, or the tombstone, instead.
   Commit entry, history, root references, cursor, receipt and any transfer
   completion atomically.
   Broadcast after commit. Sealing, publication and read renewal touch a
   bounded number of rows regardless of file size.

### Declaration replay and shared blocks

Sort distinct child IDs under each parent independently. Number batches
from zero, with 256 children except for the final remainder. Derive the
next batch from the last stored batch for that parent. Validate strictly
increasing IDs across batch boundaries. Reject gaps and overruns.
`declaration_batch` describes HTTP grouping only. Seek by
`(declaration_batch, child_id)` within `parent_id` for status, replay and GC.
The unique reverse index on `(child_id, parent_id)` supports exact path
checks and prevents duplicate children across batches of one parent.

Record creation intent in `created_here`. On replay compare IDs, kinds,
sizes, intent and any new page's expected count against the stored batch.
Return current missing IDs without reserving again, including after page
confirmation. A reused page has no child declarations in this transfer.

When two new pages reference the same new block, assign creation to the
lowest page ID containing it. Journal and submit new pages' declarations
in ascending page ID order. Other parents attach that ID without another
reservation. The sole exception to confirmed reuse is a staged **block**
whose `staged_root_generation` matches the current open upload's fresh root
generation. Check owner, kind and size as usual. An out-of-order attachment
must wait for the creating batch. One confirmed PUT satisfies every edge.
Never attach another upload's staged object. No per-edge updates are
needed on confirmation or publication.

### History and envelope limits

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
Blocks under a manifest or page store 33 to 8,388,640 bytes. Clients
check the minimum cut size for nonfinal occurrences. Each stored manifest
and page must exceed the nonce and tag size and fit in 128 KiB. Require
at least one distinct block per inline manifest or page, including when
all records repeat the same ID.

## 7. Quota and accounting

Preserve `max_file_size_bytes` during migration. Until cutover, v2 enforces
the existing limit on each encrypted object, including retries. Free allows
3 MB, Starter 5 MB and Plus 100 MB. Self-hosted vaults use zero for unlimited
size.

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

For each root or membership declaration batch, compute Δ over newly reserved IDs only.
Check `U + Δ ≤ storage_limit_bytes` and update rows and counters in one
transaction. Zero means unlimited. Roll back a rejected membership
declaration completely.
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

For a new manifest with two full pages and 2,048 distinct blocks, each
upload declares two page edges and 2,048 block edges in nine requests.
The first upload stores 2,051 objects. Replacing one block while preserving
the other cuts stores four new objects (one block, two pages and the root).
Each page has its own edges even if both pages reference the same block.
Charge that block once.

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
   If space is still insufficient, return `413 quota_exceeded`.

Access revocation and [vault sync pauses](#pausing-sync) take precedence when a request resumes.
On vault removal or shutdown, reject queued work and let admitted operations
and any outstanding deletion settle before releasing the database.

The current v2 coordinator sees staging and download authorization. The
storage streams run outside it and continue during the pause. The drain
covers coordinator operations only. In v3, apply admission per object,
including the next block of an ongoing transfer. Allow in-flight completions,
cancellations, lease renewals and releases to proceed. The root lease,
membership and unresolved-write checks below protect the file between
requests and after a timeout. Never wait for the entire file to finish.

Inactivity alone never authorizes deletion. A history purge blocks new
reads and restores of that revision and schedules cleanup in one transaction.
Acknowledge the purge without waiting for storage deletion.

### Protection and state transitions

| Object | What protects it |
| --- | --- |
| `whole` or `manifest` | Current entry, unexpired history, active root upload or valid root read lease |
| `block` | Any root protection above or any incoming edge from an inline manifest or page |
| `page` | Any incoming edge from a paged manifest |
| Any object | Unresolved storage write to its physical key |

For a block, always check both direct references and incoming edges. Use
indexed lookups by ID in `entries`, `entry_versions`, `transfers` and
`object_members.child_id`. Each edge protects its child from declaration
until detachment, even under an unpublished or deleting parent. A root
lease therefore protects all reachable pages and blocks without additional
leases. Outgoing edges never protect their parent.

Pin only the root for a transfer. Upload sessions initially expire after
24 hours without progress. Return the server's `expiresAt` on creation,
status and renewal so clients can resume without assuming a fixed lifetime.
Status queries and duplicate PUTs do not extend the deadline. Explicit
cancellation closes an unpublished session immediately. Resolve ambiguous
commits as in section 5 before abandoning an edit. Repeated cancellation
cannot undo publication. Reservations stay charged until GC confirms
deletion or absence. Shorter timeouts for idle reservations can use the
same session and expiry index later.

Read leases last 15 minutes. A valid reader can finish
after history expires, subject to access checks on each request. A new
read after expiry requires a current or retained revision.

For each direct `whole` or `block` GET, the server creates a distinct
`transfers` row with `direction = 'read'`, `phase = 'open'` and a fresh
internal transfer ID. Keep that ID private. Reject client lease operations
on both root kinds. Concurrent streams pin the same object independently.

Keep the lease through the response body, including time spent waiting
for a slow client. The server renews it before expiry while streaming.
If renewal fails, stop the stream before protection lapses. On completion,
cancellation or error, stop storage I/O and close only that stream's lease
using the transaction below. Returning response headers leaves the lease
active. If the server crashes or cleanup fails, the persisted deadline
allows the expiry job to release the abandoned lease.

Use the same eligibility rules for replacement, cancellation, expiry, purge
and repair. Recheck inside the claim transaction, including after waiting
for a lock. Use the reverse membership index to check for other parents.
For v3, `live` means storage has confirmed the object. Read authorization
still requires a published revision or an existing valid lease. The following
transitions apply to v3 objects.

| Transition | Rule |
| --- | --- |
| `staged → live` | Confirm the reservation's exact ciphertext and generation. Publication is a separate transaction. |
| `live → pending_delete` | When the last reference, edge or lease disappears, set `delete_after` and enqueue GC atomically. Start the proposed 30-minute v3 grace period once. |
| `pending_delete → live` | During grace, attach a direct block upload pin or a valid incoming edge to a confirmed block or page. Clear its deadline atomically. |
| `pending_delete → deleting` | After grace, recheck protection and claim the object irreversibly. |
| `staged → deleting` | Claim an abandoned, unconfirmed v3 reservation only after its protections and outstanding I/O have cleared. Clear `staged_root_generation` in the same update. |
| `deleting → row removed` | Require zero remaining edges and confirmed physical deletion or absence. Release the charge once. |

### Legacy history and leases

The [v2 lifecycle](../apps/api/src/server/engine/domain/blobs/lifecycle.ts)
can mark a `whole` object `pending_delete` as soon as it loses its last
current reference, even while history protects it. Preserve those rows
and deadlines during migration. After cutover, allow a new read lease
or restore of a `live` or `pending_delete` whole object only through the
exact authorized revision. A due deletion deadline does not invalidate
unexpired history. Reject `staged` and `deleting` objects.

Acquiring a lease leaves the state and deadline intact. An existing valid
lease continues to protect the object after history expires. Recheck GC
eligibility on release or expiry. A restore must revalidate the retained
version and set the object to `live` with `delete_after = NULL` in the
publication transaction. A lease alone cannot authorize a restore.

Keep legacy staging deadlines and warnings separate from v3 session expiry.
Legacy objects keep their original keys and remain read-only. Include
outstanding legacy reservations in usage.

### Direct read leases

Keep the server-managed lease for both `whole` and `block` GETs in the
initial release. A single response can outlast the 15-minute lease.
The [v2 GC policy](../apps/api/src/server/engine/domain/blobs/gc-policy.ts)
can mark a released blob due immediately. Its staging grace gives no
minimum read window. The [v3 object GET](#download-by-root-kind) streams
the storage body to the client. [Workers HTTP responses](https://developers.cloudflare.com/workers/platform/limits/#duration)
can outlast 30 minutes, and [Node's request timeout](https://nodejs.org/api/http.html#serverrequesttimeout)
covers receiving the request. A stalled response can still need storage
when GC becomes eligible.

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

### Bounded deletion and recovery

1. **Claim.** Set `deleting` and a durable, non-null `delete_after` in one
   transaction. Block new attachments, PUTs, reads and restores. Capture the
   object ID, exact physical key and storage generation. Whole keys have
   no generation.
2. **Detach.** For deleting manifests and pages, share one budget of 100
   outgoing edges per pass. Detach in primary-key order. In the same
   transaction recheck incoming edges for each child and direct references
   and leases for blocks. Leave shared children protected. Queue newly
   unreferenced children for their own grace period or staged cleanup.
   Never recurse into a child in the parent's transaction. Apply this to
   abandoned roots and partially declared pages too. If edges remain,
   defer the parent's storage DELETE and resume from remaining rows after
   restart. Blocks and legacy objects skip this step.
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

When two manifests share page P, detaching the first one leaves P and
its blocks intact. Only loss of the last incoming edge starts P's grace
period. P continues to protect its blocks until GC claims P and detaches
each edge. Reattaching P during grace recovers the entire set atomically.
After the claim, reject reuse even if all edges still exist. GC never
reads page ciphertext. A manifest, page and block can incur three
successive grace periods plus scheduling and storage delays before quota
is released.

### Unresolved PUT recovery

Serialize PUTs per physical key. Before dispatch, persist `io_until`,
pin the checksum for v3 and schedule the earliest recovery deadline in
one transaction. A non-null `io_until` protects the object against deletion
and a second PUT, even after the deadline, cancellation or transfer cleanup.
The deadline tells the server when to check storage again.

Use the shared scheduler to resume after restart. Fetch up to 100 due
objects per pass using the partial index on `(io_until, blob_id)`.

```sql
SELECT blob_id, kind, storage_generation, staged_root_generation,
       size_bytes, cipher_sha256, io_until
FROM blobs
WHERE io_until <= ?
ORDER BY io_until, blob_id
LIMIT 100;
```

Reconcile the exact physical key outside SQL. A timeout or a single
observation of absence cannot prove a write has stopped. While the outcome
is uncertain, retain the charge and reschedule with backoff. Apply results
only if the reservation, generation and observed deadline still match.
Once the write has definitively ended, clear `io_until` and settle in
one transaction. Never reuse a physical generation.

- For a v3 object, look up the reserving root by `staged_root_generation`
  against `blobs.storage_generation` and recheck its original upload.
  If the session is still open and unexpired, confirm matching bytes
  through the normal [store and seal rules](#upload-progress-and-publication).
  On confirmed absence allow an identical retry.
  On a checksum or length mismatch fail the upload and schedule cleanup.
- If the root or session is gone, cancelled or expired, recheck all
  remaining protections. Schedule abandoned reservations
  for GC. Never recreate a session or publish a late completion.
- For outstanding v2 writes use the original whole key and legacy staging
  rules. After cutover, only cleanup may follow settlement.

Reschedule the next indexed deadline after each pass, including when
more rows are already due. Only GC settlement can release the charge.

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
  immediately. Remove only the session row. Each parent's membership
  survives until GC detaches its edges.
- Delete expired receipts using their expiry index. No file lookup is needed.

For full vault deletion, persist the access revocation, stop new work, drain
I/O and confirm removal of the vault's storage prefix. Keep the vault blocked
across restarts. Clear rows in dependency order with foreign keys enabled.

1. Remove `transfers` and `mutation_receipts`.
2. Remove `object_members`, `entry_versions` and `entries`, then `blobs`.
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

Recheck path ownership, revisions, attachment, rules and local edits under
lock immediately before installation. Create without clobbering or replace
conditionally. Preserve both files on a race. Once installation starts,
recover it from the journal before cleaning up any files. Recover related
renames together. After a crash compare the original, temporary file,
backup and target before retrying. Complete only the database update if
installation already succeeded. Avoid duplicate conflict copies.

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

If video 41 stalls and note 42 succeeds, persist R = 42 and A = 40. Retry
the pending video and query beyond 42 on reconnect. Advance A to 42 after
installation. Receiving metadata alone cannot complete a pending download.

A million 1 MB files need a million direct blocks before history. A thousand
1 GB files at a 4 MiB mean need roughly 239,000 blocks plus manifests and any
pages. Model item count, version churn and retained bytes independently.

### Per-vault database capacity

Keep entries, history, reservations, receipts, membership and GC in one
SQLite database per vault on both runtimes. Keep object bodies in storage.
Cloudflare's [Durable Object limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
include 10 GB per SQLite-backed object on Workers Paid, 1 GB on Free
and 100 bound parameters per query.
Split declaration batches into smaller SQL statements in one transaction.
Track database bytes, indexes, history growth and pending cleanup separately
from U. Warn before exhausting capacity and reserve headroom for commits
and cleanup. If a new allocation would consume that headroom, reject it
with a distinct metadata capacity error. Allow reads, cancellation and GC.
Never silently shorten retention. A 1 TB payload target assumes a file count
and history workload that fit the vault database.

### Manifest history cost

Count one edge per distinct child **within each parent**, including
unpublished and retiring parents. For a new paged revision the increment is
the number of pages plus the sum of distinct block counts on **new** pages.
A block occurring on two different pages needs an edge from each. Reusing
a page adds only its incoming edge. Renames and restores of an existing
root add no edges.

Budget for fresh pages on every content edit. For 4,096 distinct blocks
in four full pages, one edit adds 4,100 edges even if only one block
changes. A 100 GiB file with 25,600 distinct 4 MiB blocks adds 25,625
edges and needs 101 declaration requests per new manifest. Include this
cost in capacity checks for retained history. The
[shared page comparison](sync-block-reuse.md#manifest-history-cost)
models a later writer optimization.

Inline history still needs a separate budget. One retained edit per
[five-minute bucket](../apps/api/src/server/engine/domain/replication/history-policy.ts)
for 365 days gives 105,120 manifests with 256 edges each, or 26.9 million
edges. With 255 shared 4 MiB blocks, a new 4 KiB tail per edit and assumed
14 KiB encrypted manifests, stored objects occupy about 3.01 GB. Estimate
metadata for the root at reservation and for new pages as their counts
arrive. Recheck capacity in every batch. Keep room for cleanup even when
the vault has spare storage quota.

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

### Rollout sequence

1. **Implement the server first.** Freeze wire formats, cryptographic
   vectors and error handling. Implement the
   [per-vault migration](#per-vault-sqlite), transfers, commits, receipts, quota and
   shared GC protections together on Cloudflare and self-hosted servers.
   Keep production on v2. Expose v3 routes and WebSocket messages only in
   isolated test deployments with separate databases and object storage.
2. **Verify the server with a test client.** Run the
   [implementation checks](#implementation-checks) for migration, storage, transfer,
   publication, history, recovery and GC on both runtimes. Exercise the
   same handlers and migrations that will ship. Verify production still
   serves v2 without advertising v3 or raising the client minimums.
3. **Verify the plugin and CLI end to end.** Ship both readers and only
   the v3 writer. Test shared Rust and Wasm vectors, bounded sources,
   recoverable installs and `before_v3` history.
   Preserve open-file identity, vault boundaries, symlink checks and
   Obsidian event handling. Initialize both durable cursors from the last
   safe checkpoint. Exercise paged reconciliation, interruption, moves,
   reinclusion and pending v2 work on CLI, desktop and mobile.
4. **Coordinate the releases.** Make compatible clients available before
   enforcing the [client minimums](#release-checks-during-sync). Set their
   shared `MIN_SUPPORTED_API_VERSION` to the production v3 server release.
   A client installed early keeps local edits pending until its server
   upgrades. Retain the legacy HTTP version check for update notices.
5. **Switch the entire deployment.** Stop admitting v2 writes and drain
   admitted coordinator operations before opening v3. Prevent old server
   instances from publishing revisions or running legacy GC against v3
   data. If the drain fails, keep v3 closed. Enforce the release checks,
   revalidate or close existing sockets and enable only the
   [v3 write paths](#v3-write-paths). Recheck queued requests before serving them.
   Run the SQLite migration before the first v3 operation on each vault,
   including after restart and on first access to an idle vault.

The same cutover applies to a self-hosted installation upgrading directly
from v2. It requires no vault activation job or change to vault creation.
A storage PUT may finish after its coordinator operation. Reject publication
of any staged v2 upload after cutover, even from a previously open session.
Keep outstanding reservations protected and charged until safe cleanup.
Compare sync failures, stuck edits and conflicts with the pre-launch baseline.

### Pausing sync

If v3 has a regression, use the existing
[`sync-pause` operation](../apps/api/src/server/modules/sync/http/admin-routes.ts)
on affected vaults. Close their sync sockets and reject both reads and
writes with `sync_paused`, including downloads, history and restores.
Recheck the pause before publishing a revision. Let storage operations
already in flight settle safely. Keep local edits and journals intact.
Unaffected vaults continue syncing on v3.

The [token service](../apps/api/src/server/modules/sync/access/service.ts)
currently lets clients clear manual pauses with `resumeSync`. Identify
rollout incidents in the existing `sync_pause_reason` and keep the pause
in force until an operator calls `sync-resume` after the fix. Preserve
repair pauses. Never reopen v2 writes or roll back to a v2-only server.

The [plugin](../apps/obsidian-plugin/src/app/plugin-controller.ts)
disables automatic sync on `sync_paused`. Affected users re-enable it
after recovery. Avoid sending `sync_paused` during a routine cutover.

### Upgrading a device with pending work

On the first compatible connection after upgrade, reconcile pending v2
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

Remove the v2 HTTP transfer client, legacy upload preparation, retry and
repair dispatch, and v2 file size admission from the first v3 clients.
Keep the code needed to read and reconcile old journals. The v3 server
retains legacy accounting, staging cleanup and GC without accepting new
v2 writes.

Retain [v2 reads](#legacy-reads), metadata authentication and old keys
for current files, history and recovery. The [merge cache](../crates/sync-runtime/src/pull/payload/download.rs),
[merge journal](../crates/sync-runtime/src/pull/payload/merge.rs) and
[replacement backup](../crates/sync-runtime/src/recovery/host/install.rs)
also use v2 encryption. Separate encrypted local snapshots from upload
buffers. Move new snapshots to a versioned, authenticated local format
before removing the v2 encoder. Never upload recovery ciphertext. Keep
decoders for existing records.

### Later transport improvements

The first release uses individual HTTP transfers, sequential manifest
uploads and fresh pages. Later proposals cover [batching](sync-batching.md),
[client transfer optimizations](sync-block-reuse.md),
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

- Before launch, verify production v2 sync and file limits still work.
  Check that production exposes no v3 routes, messages or capabilities.
  Run v3 tests on isolated Cloudflare and self-hosted deployments.
- Upgrade populated 0009 databases using the bundled and filesystem
  migrations. Verify the three new tables, unchanged legacy keys and
  counters, and ordered purge with foreign keys enabled. Test an active
  vault, an idle vault, a pre-launch vault first opened after cutover and
  a newly created vault. All must accept only v3 writes across restarts.
- Test the first v3 plugin and CLI, newer releases and their predecessors.
  Reject older clients, missing identities and insufficient capabilities
  with `4406` before `hello_ack`. Repeat on reconnect, with sessions open
  at launch and on Durable Object wake. Verify changing the plugin minimum
  leaves the CLI minimum unchanged. Both clients must reject a missing,
  invalid or older API release and preserve local edits.
- Verify that a failed drain keeps v3 closed. Cut over with a v2 storage
  PUT in flight and finish it late. Reject new legacy PUTs and staging.
  Submit a staged blob, rename, delete, single restore and batch restore
  using legacy messages, including on a valid v3 socket. Reject queued
  v2 writes and mixed batches without changing entries, history, receipts
  or cursors. Verify outstanding reservations remain charged until safe
  cleanup. Force a v3 upload failure and assert zero v2 retries.
- Verify that the old blob route serves neither GET nor PUT after cutover.
  Download current and retained `whole` revisions through the v3 object GET
  on the plugin and CLI. Verify the original storage key, ciphertext and
  decoded contents. Interrupt a large legacy download and verify cleanup
  of unverified output and a fresh GET from byte zero. Verify no retry
  uses the old route.
- [Pause sync](#pausing-sync) during a transfer. Verify socket closure,
  rejection of new reads, history queries and writes, and no publication
  by in-flight work. Verify other vaults still sync and a token request
  with `resumeSync` cannot clear the incident pause. Resume after the fix
  and re-enable sync on the plugin. Verify v2 writes stay blocked,
  local edits survive and a repair pause cannot be cleared manually.
- Upgrade offline devices with each [pending state](#upgrading-a-device-with-pending-work).
  Interrupt recovery before and after each durable change. Include a lost
  v2 reply followed by another edit, an ambiguous restore and an evicted
  retry cache. Verify no duplicate revisions, lost edits or premature
  checkpoint advances. Replay old encrypted journals without a v2 writer.
- Read, rename and restore a `whole` revision without uploading content.
  Check that the root ID and ciphertext stay unchanged and the new revision
  authenticates the reference. Edit it to produce a `block` or `manifest`
  and verify the original remains readable through `before_v3` history.
- Migrate a `pending_delete` whole object with a due deadline and retained
  history. Verify a leased read survives history expiry, new reads and
  restores then fail, and GC resumes after release. In a separate run
  restore before expiry and verify `live` with a null deadline.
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
- Test the [fresh page costs](#manifest-history-cost) with history expiry
  and cancelled uploads. Check that replay, late-page resume and bounded
  detachment use the primary key. Verify reverse lookup and per-parent
  uniqueness with the same reverse index. Test capacity rejection with
  enough space left for cancellation, reads and GC.
- Trace a block root upload on established connections. Require one
  transfer PUT and one WebSocket commit round trip, matching v2. Count
  one storage PUT for a new block and zero for reuse. Test an empty file,
  a small note and an 8 MiB root. Confirm manifests still require explicit
  sealing and that one commit can batch both root kinds.
- Remove the committed transfer and retry its PUT. Require `receipt` for
  identical input. Reject a changed checksum, transfer ID or plan, and
  a PUT for a metadata-only receipt. Verify commit replay still checks
  the mutation hash after transfer and history cleanup.
- Trace direct `whole` and `block` downloads with known revision metadata.
  Require one client GET, no client lease requests and one storage GET
  on a cache miss. Cover empty files, small notes, 8 MiB blocks and large
  legacy files. Reject unequal path IDs, extraneous `pageId` and client
  lease operations on either direct root kind. Verify that manifest reads
  and their descendants still require a valid device lease.
- For each direct root kind, stream the same object twice while its last
  history reference expires. Cancel one GET and verify the other remains
  protected through renewal and final body delivery. Reject a new GET
  for the expired revision. Test storage failure, failed renewal, crash
  recovery and duplicate release. Stall a response beyond the 15-minute
  lease and GC grace period under quota pressure. Check that GC reconsiders
  the object after the last lease ends.
- Lose the block PUT response before and after sealing. Retry across a
  restart, reject changed metadata or checksums and verify one reservation
  and one charge. Interrupt the body or cancel during storage I/O and
  verify that no incomplete transfer can seal or publish.
- Verify empty input produces a 32-byte authenticated block and deletion
  produces no root. Reject empty children, one-record manifests, page
  roots, mixed root children, nested pages, block parents, mismatched
  root kinds and reads outside the leased root. Test 256 and 257 occurrences
  of one block. Require one inline edge and two paged edges respectively.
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
- Edit one block in a two-page manifest on native Rust and Wasm. Verify
  fresh page IDs, unchanged IDs for reused blocks and the section 7 counts.
  Retry the same transfer and verify stable page IDs and no second charge.
  Use a test client to submit two manifests with a shared page. Read both
  with the first v3 readers, delete one and read the remaining manifest.
- Reject swapped page bodies, altered descriptors, duplicate page IDs in
  one root, invalid coverage and missing or extra block edges. Test a
  short final page moved before a full page. A lease on one manifest
  cannot reach a sibling of a shared page in another manifest. Reject
  cross-entry page reuse and verify client checks on content key versions.
- Swap two page-to-block edges while preserving the union of blocks.
  Reject per-page membership mismatches. Require the exact page on a
  paged block GET, including when the block is also a direct root elsewhere.
- Resume after a lost declaration or PUT response. Replay a batch and
  a confirmation, reject duplicate edges and verify that reused objects
  never increase `missing_count`. Declare one staged block from two new
  pages of one upload. Require one reservation, one confirmation and two
  edges. Reject attachment from another transfer. Block early page PUTs,
  mutations of frozen pages and sealing with incomplete descendants.
- Race a page declaration against GC during grace and after a claim.
  Cancel one of two uploads sharing a confirmed page, expire its last
  history reference and interrupt detachment. Verify the remaining edge
  keeps the page live and final deletion releases exactly one charge.
- Drop the last direct reference and last inline or page edge in both orders.
  Repeat with history, a read lease, a cancelled upload and an unpublished
  declaration. Race both forms of reuse against a GC claim during cleanup.
  Verify the winning attachment prevents deletion or the winning claim
  rejects reuse. Release the charge exactly once after final deletion.
- Interrupt deletion after 100 edges at each level. Restart and verify
  that the deleting parent survives until all its edges are detached,
  shared blocks and pages survive and unshared children are scheduled
  once. Repeat with a cancelled upload and a partially declared page.
- Exercise read renewal across history expiry, unresolved PUTs after a
  restart, partial deletion, duplicate success and stale failures after
  generation changes. Check both the physical keys and charged bytes.
- Restart with more than 100 due PUTs. Remove a cancelled upload's session
  and detach its edges before the final write settles. Verify the scheduler
  drains the backlog, uncertain writes stay charged and late completion
  cannot seal an abandoned upload. Race a stale recovery result with a retry.
- Check query plans with many staged rows and many retained revisions of
  one block. Require indexed recovery in deadline order and an exact revision
  seek. Expire one revision and verify that another cannot authorize its GET.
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
blocks or pages across content key changes and can restore old content
after rotation.
Test mobile download on a host without bounded local reads, with separate
cases for new and occupied paths. Measure peak RSS and note
latency under load on real devices. Production v3 and R2 integration remain
untested. The Plus vault quota remains 5 GB. A 1 TB vault requires a
larger quota or self-hosting. Budget separately for history, metadata,
reservations and installation space.

See [compatibility fixtures](../packages/sync-runtime/tests/fixtures/README.md).

## Appendix. Vault database migration

The shared vault table on D1 and self-hosted libSQL needs no protocol
columns. Vault creation and lookup stay unchanged. Only the per-vault
sync database needs a schema migration.

### Per-vault SQLite

This SQL is a design draft against the current 0009 schema. The follow-up
PR will package it for both runtimes. Retain the existing `(state, delete_after)`
index. Membership foreign keys protect both ends of each direct edge until
detachment. The existing 0009 database has no v3 membership rows to rewrite.
Validate leases transactionally because expired session rows may outlive
objects. See section 6 for cross-row invariants.
Use a separate Drizzle statement breakpoint for each statement when packaging
the migration. Measure upgrade time on populated vaults before deployment.
New CHECK constraints and indexes can scan existing rows. Keep foreign keys
enabled and verify the legacy usage counter and object keys after upgrade.

Keep the revision index non-unique because different history captures
may share a source revision.

```sql
ALTER TABLE blobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'whole'
    CHECK (kind IN ('whole', 'block', 'manifest', 'page'));
ALTER TABLE blobs ADD COLUMN owner_entry_id BLOB;
ALTER TABLE blobs ADD COLUMN cipher_sha256 BLOB;
ALTER TABLE blobs ADD COLUMN io_until INTEGER CHECK (io_until >= 0);
ALTER TABLE blobs ADD COLUMN storage_generation BLOB
    CHECK ((kind = 'whole' AND storage_generation IS NULL) OR
           (kind <> 'whole' AND typeof(storage_generation) = 'blob' AND length(storage_generation) = 16 AND size_bytes >= 0));
ALTER TABLE blobs ADD COLUMN staged_root_generation BLOB
    CHECK ((kind <> 'whole' AND state = 'staged' AND
            typeof(staged_root_generation) = 'blob' AND length(staged_root_generation) = 16)
        OR ((kind = 'whole' OR state <> 'staged') AND staged_root_generation IS NULL));
ALTER TABLE blobs ADD COLUMN page_members INTEGER
    CHECK ((kind = 'page' AND typeof(page_members) = 'integer' AND page_members BETWEEN 1 AND 1024)
        OR (kind <> 'page' AND page_members IS NULL));
CREATE UNIQUE INDEX idx_storage_generation ON blobs(storage_generation)
    WHERE storage_generation IS NOT NULL;
CREATE INDEX idx_blobs_pending_io ON blobs(io_until, blob_id)
    WHERE io_until IS NOT NULL;
CREATE INDEX idx_entry_versions_revision
    ON entry_versions(entry_id, source_revision, blob_id, expires_at);
ALTER TABLE coordinator_state ADD COLUMN usage_epoch INTEGER NOT NULL DEFAULT 0
    CHECK (usage_epoch >= 0);

CREATE TABLE object_members (
    parent_id BLOB NOT NULL REFERENCES blobs(blob_id),
    child_id BLOB NOT NULL REFERENCES blobs(blob_id),
    declaration_batch INTEGER NOT NULL CHECK (declaration_batch BETWEEN 0 AND 3),
    created_here INTEGER NOT NULL CHECK (created_here IN (0,1)),
    PRIMARY KEY (parent_id, declaration_batch, child_id),
    CHECK (parent_id <> child_id)
) STRICT, WITHOUT ROWID;
CREATE UNIQUE INDEX idx_members_child ON object_members(child_id, parent_id);

CREATE TABLE transfers (
    transfer_id BLOB PRIMARY KEY NOT NULL CHECK (length(transfer_id) = 16),
    direction TEXT NOT NULL CHECK (direction IN ('upload','read')),
    user_id TEXT NOT NULL, local_vault_id BLOB NOT NULL, entry_id BLOB NOT NULL,
    root_id BLOB NOT NULL, mutation_id BLOB, base_revision INTEGER,
    request_hash BLOB,
    phase TEXT NOT NULL CHECK (phase IN ('open','sealed','committed','closed')),
    expires_at INTEGER NOT NULL,
    member_kind TEXT CHECK (member_kind IN ('block','page')),
    expected_members INTEGER, declared_members INTEGER NOT NULL DEFAULT 0,
    missing_count INTEGER NOT NULL DEFAULT 0,
    CHECK (direction <> 'upload' OR
           (mutation_id IS NOT NULL AND request_hash IS NOT NULL AND length(request_hash) = 32)),
    CHECK (direction <> 'upload' OR (base_revision IS NOT NULL AND base_revision >= 0)),
    CHECK (direction <> 'upload' OR (expected_members IS NOT NULL AND
        declared_members <= expected_members AND
        expected_members BETWEEN
          CASE WHEN member_kind IS NULL THEN 0 ELSE 1 END AND
          CASE member_kind WHEN 'page' THEN 1024 WHEN 'block' THEN 256 ELSE 0 END)),
    CHECK (expires_at >= 0 AND declared_members >= 0 AND missing_count >= 0)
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
    upload_request_hash BLOB CHECK (upload_request_hash IS NULL OR length(upload_request_hash) = 32),
    restore_source_revision INTEGER CHECK (restore_source_revision > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    cursor INTEGER NOT NULL CHECK (cursor > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    PRIMARY KEY (local_vault_id, mutation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_receipt_expiry ON mutation_receipts(expires_at);
```
