# Synch v3 sync design

**Proposal · Updated 2026-12-14** · Obsidian plugin, Rust CLI, Cloudflare and self-hosted servers.
The active sync path still writes v2. Section 8 describes the shared server
GC and request handling. The v3 protocol, schema and transfer protections
are planned for a follow-up PR.

**v3 is the default for writes. The plugin and CLI read both v2 and v3.**
At launch, the server requires the [first plugin release with v3 support](#release-checks-during-sync)
or later for every vault. New vaults start on v3. During rollout, the
updated clients keep the v2 writer only for existing vaults explicitly
on v2. Once a vault switches to v3, all devices write v3 there.
[Retire the v2 writer](#retiring-the-v2-writer) after stabilization.
Existing v2 files and history stay readable in place.

After activation, every new or edited file uses the same v3 block format.
Partition plaintext with FastCDC 2020 using fixed 1/4/8 MiB minimum, target
and maximum sizes. Reference the block directly when there is one cut.
For two or more occurrences, reference a manifest that orders the blocks.

| Root kind | When to use it | How to read it |
| --- | --- | --- |
| `block` | One block, including an authenticated zero-length block for an empty file | Decrypt the block as the file |
| `manifest` | Two or more block occurrences | Read Manifest v1, any index pages and the blocks in order |
| `whole` | v2 content, read-only after activation | Decode the original v2 ciphertext |

The root kind selects the decoder. **v3 uses hierarchical membership from
the first release.** Count block occurrences before deduplication.

```text
1 occurrence       block
2–256              manifest → blocks
257–1,048,576      manifest → pages → blocks
```

Each arrow represents direct membership. A paged manifest stores only
page edges. Multiple manifests of the same entry can [share a page](#page-reuse)
and all its block edges. A block can also serve as a direct root. This
is a directed acyclic graph with at most two hops. Each shared object
keeps one ciphertext, storage key and quota charge.

The first v3 release [batches small block PUTs](#small-block-put-batches)
when several files are ready together. Every file keeps its own ciphertext,
transfer, storage key and commit result.

All plans drop the per-file size limit at v3 activation. Vault quotas and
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

Rust owns ordering, conflicts and retries. The shared engine selects one
writer per vault from the [current policy](#protocol-capabilities). Keep
version-specific planning, encryption, transfer and commit logic inside
each writer. The v3 path takes a stable source and verifies reads before
installation.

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
  After activation, existing v2 files migrate on edit without a vault-wide rewrite.
  Reading and scanning never trigger migration.
- A source exposes bounded sequential reads and identity checks. Random
  access is optional. Only a ready result permits commit. Distinguish source
  changes, retry deadlines, cancellation, quota, space and unsupported hosts.
  Ignore stale completions for a different operation, content reference
  or key version.

### v3 write paths

After activation, all new commits use v3 revision metadata, even when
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
FastCDC gear hash has no role in identity. A full sequential local scan
may be required.

```text
revision 7    M7 -> A B C D
revision 8    M8 -> A X C D
```

In this separate example the client uploads X and M8. A peer with a verified
local copy of revision 7 can [reuse A, C and D on download](#local-block-reuse)
and fetch only X plus metadata. If history retains M7, it protects B.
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

### Page reuse

Manifest v1 separates a page's ordered block records from its placement
in a file. All readers and servers support shared pages from the first v3
release. A writer may always create fresh pages.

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

After assigning block IDs, look up candidates by digest in a verified
manifest from the same vault, entry, content key version and page format.
Compare the exact ordered records, including IDs, lengths and hashes,
one candidate at a time. Reuse the existing ID and ciphertext at any
valid position. Give changed pages fresh IDs. Use a page ID at most
once per manifest. If identical record groups repeat within one manifest,
assign separate page IDs.

For example, P and Q each contain 1,024 records. Editing one block in Q
without shifting other records yields a new page R.

```text
revision 10    M10 -> [P, Q]
revision 11    M11 -> [P, R]    upload the changed block, R and M11
revision 12    M12 -> [R, P]    upload only M12 if the cuts and records match
```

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
  Verify bytes from either source against the authenticated block record.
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
| Small PUT batch, including framing | 32 items / 1 MiB | 16 items / 256 KiB |

Reserve `4 × maximum block size + 4 MiB` per block, initially 36 MiB
regardless of root kind. Include the reusable 8 MiB window and EOF probe.
Charge any extra read-ahead separately. For small notes, start with a
bounded read of up to 1 MiB plus one byte. At confirmed EOF up to the
minimum cut size, use the sole block directly. Reserve for the actual
buffer bound and acquire additional capacity before growing the window.
Three desktop slots reserve 108 MiB, leaving
28 MiB after the notes reserve. One mobile slot leaves 20 MiB after notes.
Keep the current whole-file upload admission policy only for the
temporary v2 writer. Apply the v3 budget to v3 transfers.
Measure process RSS separately.

Acquire capacity before allocating or locking paths. Release buffers after
the final consumer. Reduce concurrency under pressure and defer work when
one block cannot fit. Avoid oversized exclusive admission. Prioritize notes
at the next slot while ensuring attachments progress. Apply bounds to v2,
previews, merges, configuration and journal replay. Preserve both versions
when a merge cannot fit. Require enforceable bounds for unknown lengths.

Charge queued ciphertext, framing, retry retention, transport copies and
the Wasm bridge against the same budget. Reserve assembly space before
collecting items. Release plaintext and scratch buffers after encryption.
Flush early or use a single PUT when the next item cannot fit. Never
hold the last available bytes waiting to allocate the outgoing request.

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

At v3 launch, set `minClientVersion["obsidian-plugin"]` in
[metadata.json](../apps/api/metadata.json) to the version of the first
published Obsidian plugin that implements v3. Apply this minimum on
Cloudflare and self-hosted servers, even for vaults still writing v2.
The CLI has its own minimum. The plugin and CLI in turn require the
first v3 server release or later.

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
4. When enforcing the new minimums, recheck open sessions before
   accepting further sync operations. On wake the Durable Object repeats
   the check for restored sessions. Close outdated sessions and those
   missing a client identity with `4406`.
5. On `4406`, stop automatic retries, preserve local state and prompt
   for a client update. The code alone is sufficient. If the close
   frame is lost, normal reconnection repeats the check in `hello`.

Until the v3 release checks take effect, legacy plugins may omit both
fields together and existing attachments may lack a client identity. Keep
`GET /v1/obsidian-plugin/version-check` and its `apiMajor: 1` field
for those plugins. A claimed version is a compatibility hint. Vault
safety still depends on enforcing the protocol capabilities below.

### Protocol capabilities

Keep the `synch.v1` WebSocket subprotocol. In `hello`, distinguish readable
formats from writable formats. The plugin and CLI advertise reads of
`whole`, `block` and `manifest`, including inline and paged membership.
Advertise both write versions during rollout and only v3 after removing
the v2 writer. Require capabilities at v3 launch, including on vaults
awaiting activation.

The minimum API release establishes server compatibility. Each vault
controls activation independently. Return `minReaderVersion`, `writeVersion`
and object limits in `hello_ack`.
Refresh policy on reconnect and on `policy_updated`. Revalidate or close
existing sessions when the policy changes. Enforce the stored policy on
every HTTP and WebSocket operation, including requests already queued.

Use the [vault state table](#rollout-sequence) for every new write.
Require a supported reader version and an explicit `writeVersion` supported
by the client. Never infer the writer from `apiVersion`, a file's root kind
or a zero size limit. On a missing, inconsistent or unsupported policy,
keep local edits queued and show the reason. A [vault sync pause](#pausing-sync)
stops both reads and writes regardless of the selected writer.

Record offline edits without choosing a writer from stale policy.
Bind each prepared mutation and retry to its vault and write version.
Recheck policy before dispatch and at server admission and publication.
On activation, stop sending v2 requests and
[reconcile pending work](#upgrading-a-device-with-pending-work).
Never try the other writer after a timeout, quota failure, unsupported
device operation or protocol error.

Ship small block PUT batching on both servers and in the shared client
with v3. Advertise the following optional transport field in `hello_ack`
for a v3 writer. The numbers are initial ceilings for batch version 1.

```json
{
  "blockPutBatch": {
    "version": 1,
    "maxItems": 32,
    "maxItemCipherBytes": 65568,
    "maxBodyBytes": 1048576
  }
}
```

Apply the lower of advertised and local ceilings. Refresh on reconnect.
Missing, unknown or unusable batch capabilities select individual v3
PUTs. A server can disable batching independently of the vault write
version. The normal write policy still applies.

### Content references and transfers

Vaults still on v2 use the existing v2 write protocol. The following
rules describe v3. Use `contentRef = { rootKind, rootId }` in negotiated
entry, history, commit and restore messages. The kind identifies the content format.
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
| `PUT /transfers/batch` | Submit independent new small block roots in one bounded request |
| `PUT /transfers/{t}` | Create or resume a transfer. Seal a block root in this request or open a manifest upload |
| `PUT /transfers/{t}/members/{parentId}/{batch}` | Declare up to 256 direct children of the root or a new page and return missing IDs |
| `PUT /transfers/{t}/objects/{id}` | Store a reserved object after validating its path, ciphertext length and checksum |
| `GET /transfers/{t}?parentId=…&after=…` | Return transfer and root status plus a bounded batch of the selected parent's children |
| `POST /transfers/{t}/renew` | Extend a valid session |
| `POST /transfers/{t}/seal` | Seal a complete manifest upload and freeze its membership |
| `DELETE /transfers/{t}` | Close the unpublished upload and release its root lease |
| `PUT /roots/{r}/reads/{id}` | Acquire or renew a device read lease for a manifest or legacy whole root |
| `GET /roots/{r}/objects/{id}` | Stream an authorized object. Supply `pageId` for a block reached through a page |
| `GET /roots/{r}/members?parentId=…&after=…` | List direct children of the leased root or one of its pages |
| `DELETE /roots/{r}/reads/{id}` | Release a device read lease |

### Upload by root kind

Generate and journal `transferId` on the client before the first request.
Send `entryId`, `mutationId`, `baseRevision`, `contentRef`, `rootCipherBytes`,
`memberKind`, `expectedMembers` and `reuseRoot` in the headers of `PUT /transfers/{t}`.
Persist a SHA-256 fingerprint of these canonical fields and the supplied
ciphertext checksum, if any, in `transfers.request_hash` at reservation.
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
page ID. For a reused page, attach only the page ID with its reuse metadata.
Its complete, immutable block membership is already stored. An inline
root has no page declarations. A paged root has no direct block declarations.

Upload missing blocks, then each new page once its blocks are confirmed.
Supply `pageId` on a paged block PUT to identify a declaring page. Store
the new manifest and call `POST /transfers/{t}/seal` before commit. A page
needs no separate transfer, seal request or WebSocket mutation.

Plan the manifest before opening the transfer. The first scan determines
the distinct IDs, declaration order, exact root size and file digest.
With a stable snapshot and bounded random access, reread only missing
block ranges and verify each against the plan. Otherwise use a second
sequential pass and check source identity and hashes again. Revalidate
the source before commit. Cancel an unpublished plan if the source changes.

Sending blocks during the first scan would require a different contract.
The initial request could no longer pin final counts and size, and later
IDs could sort before an acknowledged declaration. Such a protocol must
define replay order, final reservations and cleanup when input changes
or quota runs out before EOF. Keep the fixed plan for the initial release.

Use one storage PUT per new object. [R2](https://developers.cloudflare.com/r2/objects/upload-objects/#part-size-limits)
and [S3](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)
multipart minimums would constrain small nonfinal parts.

### Small block PUT batches

Use `PUT /transfers/batch` for two or more independent **new block
roots** from one vault, user and local vault. Register the literal route
before the transfer ID route. A block of 32 to 65,568 ciphertext bytes
qualifies, including an authenticated empty file. Keep reused roots,
manifest uploads, pages, child blocks and larger files on their existing
paths. A small file is eligible regardless of extension. Batching never
changes partitioning, encryption or the content reference.

**Scheduling.** In the shared [Rust push queue](../crates/sync-runtime/src/push/queue.rs),
separate encryption completion from upload completion. Journal each plan
and transfer ID before enqueueing its ciphertext. Release the preparation
slot while keeping the entry owned and its bytes charged. This lets
[12 workers](../crates/sync-runtime/src/push/run.rs) fill a 32-item batch.
Count queued and in-flight entries as unfinished work within the existing
100-entry ownership limit. Neither state permits commit or ends the drain.

Send a lone edit or priority note immediately. During a backlog, collect
ready items in admission order. Flush on the first count or byte limit,
memory pressure, end of work or 5 ms from the first queued item. Allow
the timer to run even with no worker completion. Use one ordinary PUT for
a singleton. Never wait for a slower file or the WebSocket commit timer.

Start with one batch in flight per vault per client. The 5 ms timer
limits collection time only. If the slot is busy, keep at most one batch ready,
pause further batch preparation and dispatch as soon as the slot opens.
Priority edits can still use individual PUTs. Before dispatch, remove
superseded or cancelled entries and recheck the remaining plans. Skip an
empty batch. After dispatch, cancelling one item must preserve the other
transfers. Resolve that item's status and close it if unpublished.

**Wire format.** Send `application/octet-stream` with no compression.
Use unsigned big-endian integers and UUIDs in canonical 16-byte order.

```text
header         ASCII "SBT1" | count:u16
descriptors    count × 108 bytes in request order
               transferId:16 | mutationId:16 | entryId:16 | rootId:16
               baseRevision:u64 | rootCipherBytes:u32 | cipherSHA256:32
bodies         concatenated encrypted block envelopes in descriptor order
```

Use the exact single-PUT envelope and SHA-256 over those bytes. Imply
`rootKind=block`, absent `memberKind`, `expectedMembers=0` and
`reuseRoot=false`. Compute the same per-transfer request fingerprint as
for the single PUT. Batch order and framing never enter that fingerprint.
Exclude paths, plaintext hashes, keys and revision metadata. The batch
needs no persistent ID, receipt or database table.

**Admission.** Authenticate the request and check policy. Reserve bounded
server memory before reading the body. Enforce the cap while reading even
without Content-Length. Validate the magic, negotiated count and item
length bounds before reserving any object. Require exact length
`6 + 108 × count + sum(rootCipherBytes)`, revisions in `[0, 2^53 − 1]`
and unique IDs within each UUID column. Reject invalid framing, duplicate
IDs, truncation or trailing bytes as a whole.
Validate each ciphertext checksum before its own reservation. A bad
checksum rejects only that item.

Process reservations in request order under section 6. Check current
access and policy per item, including after waits. Use independent
transactions and bounded storage concurrency. Reserve each item as a
write slot opens. Start with at most four object writes per request.
Leave capacity for coordinator calls under
[Workers connection limits](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections).
Never hold a transaction or all item locks across storage I/O. Apply the
same generation, checksum, confirmation and seal rules as for single PUTs.
One new object still costs one storage PUT. A slow write can delay the
entire response. Bound the wait by the request deadline. Report unresolved
writes as `pending` and unstarted items as `not_attempted` while retaining
protection for outstanding writes under section 8.

**Response and recovery.** Return HTTP 200 with a JSON `results` array
containing one object per descriptor. Include `transferId`, `mutationId`,
`status` and the applicable `code`. Match by ID regardless of completion
order. Include `expiresAt` for active transfers.

| Item status | Client action |
| --- | --- |
| `sealed` | Persist the proof. Revalidate the source and edit before commit. |
| `receipt` | Replay the original commit for the recorded result. No new reservation. |
| `rejected` | Apply the supplied single-transfer error code to that item. |
| `pending` | Query by transfer ID for unresolved or incomplete storage I/O. |
| `not_attempted` | Keep the item queued. Respect any quota stop before retrying. |

Only a confirmed seal makes an item eligible for `commit_mutations`.
Keep the existing ordered commit and contiguous checkpoint rules. HTTP
success alone never publishes a revision. Retain sealed work beyond a
commit boundary in the journal. Resolve an ambiguous commit via receipts
or revision reconciliation before resending any file data.

Before admission, use `400 invalid_batch`, `413 batch_too_large` or
`404 batch_unsupported` with zero side effects. On a size rejection shrink
the batch or use single PUTs. On explicit unsupported capability disable
batching for this connection. Reserve request-level 401 for authentication
failure before any item starts, since the [plugin transport](../packages/sync-transport/src/access/request-client.ts)
can resend on 401. Recheck each plan before any automatic resend. If
access changes after admission, stop new work and settle in-flight writes
under the usual transfer rules. Omit details the caller can no longer read.
Treat a response cut short by revocation as uncertain.

On timeout, disconnect, restart or malformed results, query uncertain
transfers by their original IDs. Reject duplicate or unexpected result
IDs or mismatched mutation IDs. Preserve known seals. Follow the
single-PUT recovery rules below. Resend only confirmed missing bodies
with identical ciphertext and IDs. Never blindly retry the whole batch.

### Upload retry and commit

If the block PUT response is lost, query the transfer by ID. Commit a
sealed transfer directly. For an open transfer, let the server reconcile
outstanding writes. Resend the original PUT with identical ciphertext
only if the block is still missing. A batch can also stop before a transfer
is created. If an authorized lookup confirms no transfer and the journal
shows no commit was sent, retry that item with its original single PUT.
A generic 404 or an access error cannot establish absence. A matching
retry of a sealed transfer returns its status without charging, storing
or sealing again. If the commit response is lost, replay the original
mutation for receipt lookup.

Persist block offsets, lengths and hashes incrementally. Keep unacknowledged
ciphertext in a bounded cache. Resolve lost responses from server state first.
If ciphertext is lost, resolve any ambiguous commit before restarting an
unpublished plan with a new mutation ID and fresh IDs for newly encrypted
objects. Reuse verified, confirmed blocks and pages in the new session.
If any block ID changes, rebuild its containing pages and the root before
sealing revision metadata. If only a page ID changes, rebuild the root.
Never change a declaration in place on retry.

On resume, query the transfer with `parentId` omitted for the root.
When the selected parent is a page, require a direct root edge with
`created_here = 1` for both status and batch replay. Follow the journal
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

**Manifest root.** Acquire one device lease for the requested revision
before fetching the manifest. Use it for the manifest itself, membership
queries and all descendant reads. In one transaction check the caller,
lease, entry, live generations and the exact path under the leased root M.

| Request | Required path |
| --- | --- |
| Read M or list its direct children | Leased manifest M |
| Read inline block B | M → B |
| Read page P or list its blocks | M → P |
| Read paged block B with `pageId=P` | M → P and P → B |

Use one indexed lookup per edge. Reject a missing or extraneous page ID.
A shared page grants no access to its other parents or their siblings.
Bind membership cursors to the root and parent. Verify each direct set
under section 3, including blocks obtained locally. Renew before expiry
and release on completion, failure or cancellation. Legacy `whole` roots
retain the explicit device lease and the decoder in section 4.

Section 8 explains [why direct block reads keep their server lease](#direct-block-read-leases).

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
| `coordinator_state` | Add reader and writer versions and the usage epoch. |
| `maintenance_jobs`, `local_vault_connections`, `sync_access_revocations` | Keep existing tables. Schedule expiry and GC through the shared scheduler. |
| `object_members` | One row per direct parent and distinct child. Shared pages own one immutable set of block edges across all parents. |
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
   The `whole` kind is read-only once v3 is active.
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
   first PUT and perform storage I/O outside SQL. Verify kind, length and
   checksum. For a new block root, reserve before streaming the initial
   PUT body to storage. Resolve ambiguous PUTs before confirming.
   On the first confirmed `staged → live` transition for that generation,
   clear `staged_root_generation`, freeze any page's outgoing edges and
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
   recheck write policy and base revision. Require a valid lease and sealed
   transfer for uploaded content. For [operations without a transfer](#v3-write-paths),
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

**v2 active.** Preserve `max_file_size_bytes` during migration. Until
activation, advertise and enforce the existing limit on the whole encrypted
object, including retries. Free allows 3 MB, Starter 5 MB and Plus 100 MB
per file. Self-hosted vaults use zero for unlimited size.

**v3 active.** Remove the per-file cap on every plan. Derive the effective
limit from the vault's write version. Set `policy.maxFileSizeBytes` to zero
in `hello_ack` and `policy_updated` for compatibility, including after plan
changes. Ignore the legacy column for v3 reservations and commits. Keep
the logical length encrypted. Continue to enforce vault quota, metadata
capacity and the format bounds in section 3.
Distinguish these failures from the v2 `file_too_large` policy.

On activation or reconnect to a v3 vault, [recheck blocked edits](../crates/sync-runtime/src/push/blocked.rs)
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

Small block PUT batches reserve each root separately. Charge each new
reservation for its ciphertext length. Framing and descriptors consume
no vault quota.
On the first definitive quota failure, report `rejected` with
`quota_exceeded`, stop admitting later items and mark them `not_attempted`.
Finish already admitted work. This preserves the [push driver's quota
boundary](../crates/sync-runtime/src/push/run.rs) and allows earlier
sealed items to commit. Other file-specific errors leave siblings eligible.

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

For the [page reuse example](#page-reuse), assume 2,048 distinct blocks
per revision. Every manifest sets `memberKind = page` and
`expectedMembers = 2`. The last column counts distinct new objects
including the root, equal to `missing_count` if all declarations precede
the first object PUT.

| Root | New root edges | New page → block edges | Declaration requests | New objects |
| --- | ---: | ---: | ---: | ---: |
| M10 → P, Q | 2 | 2,048 | 9 | 2,051 |
| M11 → P, R | 2 | 1,024 | 5 | 3 |
| M12 → R, P | 2 | 0 | 1 | 1 |

M11 adds the changed block, R and M11. M12 stores only its manifest.
If two pages share a block, each page has an edge but U counts it once.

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
   If space is still insufficient, return `413 quota_exceeded` for a
   single allocation or the item-level quota result for a small PUT batch.

Access revocation and [vault sync pauses](#pausing-sync) take precedence when a request resumes.
On vault removal or shutdown, reject queued work and let admitted operations
and any outstanding deletion settle before releasing the database.

The current v2 coordinator sees staging and download authorization. The
storage streams run outside it and continue during the pause. The drain
covers coordinator operations only. In v3, apply admission per object,
including each item of a small PUT batch and the next block of an ongoing
transfer. The batch envelope holds no admission slot while waiting. Allow in-flight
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
for a lock. Use the reverse membership index to check for other parents.
For v3, `live` means storage has confirmed the object. Read authorization
still requires a published revision or an existing valid lease.

| Transition | Rule |
| --- | --- |
| `staged → live` | Confirm the reservation's exact ciphertext and generation. Publication is a separate transaction. |
| `live → pending_delete` | When the last reference, edge or lease disappears, set `delete_after` and enqueue GC atomically. Start the proposed 30-minute v3 grace period once. |
| `pending_delete → live` | During grace, attach a direct block upload pin or a valid incoming edge to a confirmed block or page. Clear its deadline atomically. |
| `pending_delete → deleting` | After grace, recheck protection and claim the object irreversibly. |
| `staged → deleting` | Claim an abandoned, unconfirmed v3 reservation only after its protections and outstanding I/O have cleared. Clear `staged_root_generation` in the same update. |
| `deleting → row removed` | Require zero remaining edges and confirmed physical deletion or absence. Release the charge once. |

Keep legacy staging deadlines and warnings separate from v3 session expiry.
After the vault switches to v3, legacy objects keep their original keys
and remain read-only. Include outstanding legacy reservations in usage.

### Direct block read leases

Keep the server-managed lease for direct GETs in the initial release.
The [v2 GC policy](../apps/api/src/server/engine/domain/blobs/gc-policy.ts)
can mark a released blob due immediately. Its staging grace gives no
minimum read window. Even with the v3 grace period, the
[download route](../apps/api/src/server/modules/sync/transfer/routes.ts)
streams the storage body to the client. [Workers HTTP responses](https://developers.cloudflare.com/workers/platform/limits/#duration)
can outlast 30 minutes, and [Node's request timeout](https://nodejs.org/api/http.html#serverrequesttimeout)
covers receiving the request. A stalled response can still need storage
when GC becomes eligible.

Measure lease inserts, closes and cleanup during a many-note initial sync.
Removing the per-GET row is a server-only optimization. Require all three
guarantees on R2, S3 and local disk before enabling it. Manifest and legacy
reads retain their device leases across requests.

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

Detaching M10 → P leaves P and its block set intact while M11 or M12
references it. Only loss of the last incoming edge starts P's grace
period. P continues to protect its blocks until GC claims P and detaches
each edge. Reattaching P during grace recovers the entire set atomically.
After the claim, reject reuse even if all edges still exist. GC never
reads page ciphertext. A manifest, page and block can incur three
successive grace periods plus scheduling and storage delays before quota
is released.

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
block, complete length and file digest. Journal operation, content reference,
paths, expected local and remote versions, recovery phase and verified
contiguous offset. Keep plaintext out of the sync database and retry queue.

### Local block reuse

For a manifest download, use the installed revision as an optional source.
Acquire the normal read lease and verify the target revision, manifest,
pages and membership as usual. An authenticated earlier block root or
manifest for the same vault, entry and content key version can supply
candidate offsets. Save a bounded index of block IDs, offsets and lengths
with the installed revision. Use it only while it matches the installed
revision and local file identity. Skip reuse when the index or safe range
reads are unavailable.

1. Walk the target records in order. For each matching ID and length, read
   the candidate range from the managed file. Verify its exact length and
   SHA-256 against the authenticated **target** record before staging it.
   An offset or a previous successful install alone proves nothing.
2. Fetch and authenticate missing or mismatched blocks under the lease.
   Stop using the local source if its identity changes. A failed local
   check never grants permission to overwrite a local edit.
3. Feed every occurrence into the same whole-file hash and private staging
   file, regardless of source. Keep the lease valid through verification.
   Never patch the installed file in place. Apply the installation checks
   below even when no block GETs were needed.

This saves network traffic while retaining the full staging space and
verification work. A reader needs neither FastCDC nor a persistent copy
of each block. Keep the single GET path for direct roots.

### Interruption and installation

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

For 4,096 distinct blocks in four full pages, a one-page edit adds 4 root
edges and 1,024 block edges. Preserving all four pages adds 4 edges.
Rewriting all pages adds 4,100. With a single page, changing any record
rewrites the entire page. Insertions can shift page boundaries even when
most block ciphertext survives.

The local SQLite 3.53.0 model below compares the previous flat proposal
with the appendix schema. Sum `dbstat.pgsize` for the membership table
and its unique reverse index using 4 KiB database pages and random
16-byte IDs. Retain all versions, replace the first block per edit and
reuse every unchanged page. Each file starts with distinct blocks.
These measurements exclude object bodies, other tables and GC churn.

| Files × versions × blocks | Flat edges | Hierarchical edges | Flat MiB | Hierarchical MiB |
| --- | ---: | ---: | ---: | ---: |
| 10 × 100 × 256 | 256,000 | 256,000 | 22.96 | 23.11 |
| 4 × 64 × 1,024 | 262,400 | 262,400 | 22.70 | 23.20 |
| 1 × 100 × 4,096 | 410,000 | 105,872 | 34.65 | 9.09 |
| 1 × 100 × 25,600 | 2,562,500 | 129,476 | 217.62 | 11.14 |
| 1 × 2 × 65,536 | 131,200 | 66,688 | 11.60 | 5.77 |

For a 100 GiB file with 25,600 blocks of 4 MiB each, replacing one block
adds 25 page references and 1,024 block references. This takes five
declaration requests, down from 101 for the flat layout. A first upload
still needs 101. Downloaders must verify each page's membership even
when they can reuse local file bytes.

The replay flag adds some overhead when no pages are shared. Replacing
all 4,096 blocks in each of 10 versions yielded 41,000 edges in both
layouts, using 3.48 MiB flat and 3.50 MiB hierarchical.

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
pages. Reuse verified local ranges when supported. Otherwise fetch and
authenticate each needed block. Process one block at a time, update the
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
- [ ] Set the [plugin minimum](#release-checks-during-sync) and the
  independent `minClientVersion.cli` to their first v3-capable releases.
  Keep them fixed across compatible deployments. Require identity and
  capabilities in `hello` and revalidate sessions open at launch.
- [ ] Enforce the vault's protocol policy on HTTP and WebSocket operations,
  including sessions already open at activation. Keep the legacy HTTP
  endpoint and `apiMajor` until older plugins no longer rely on them for
  update notices. Revisit the `plugin-version` module name and move the
  shared sync policy when retiring the legacy HTTP route.
- [ ] Verify writer selection and the transition of pending work on the
  plugin and CLI against both Cloudflare and self-hosted servers.

### Rollout sequence

1. In the implementation PR, freeze message contracts, content references,
   cryptographic vectors, small PUT batch framing and error handling.
   Ship the batch route and single PUT fallback on both runtimes. Add v3
   protection checks to the shared server GC. Ship the GC changes and v3
   support together. Preserve the existing policy on migrated vaults.
   Verify migrations, storage, transfers and receipts with a test client
   before enabling v3 for any production vault.
2. Extend the shared engine, native and plugin adapters with bounded sources
   and recoverable installations. Preserve open-file identity, vault boundaries,
   symlink checks and Obsidian event handling. Verify bounded v2 current and
   history reads. Initialize both durable cursors from the last safe checkpoint.
   Test paged reconciliation, interruption, moves and reinclusion.
3. Ship both readers and both writers in the first v3 plugin and CLI.
   The temporary v2 writer still requires a v3-capable server.
   Verify typed references, journals, small PUT scheduling and `before_v3`
   history with shared Rust and Wasm vectors. Exercise CLI, desktop and
   mobile independently. Make compatible releases available before
   enforcing the new client minimums.
4. At launch, enforce the release checks on all vaults. Start new vaults
   on v3. Activate existing vaults in stages. For each selected vault,
   use the [coordinator's admission control](../apps/api/src/server/engine/application/vault/activity.ts)
   to briefly queue new sync reads and writes while admitted operations
   finish. Serialize this with [quota cleanup](#scheduling-and-quota-pressure).
   If the drain times out or sync is paused, defer activation.
5. In one transaction, check that sync is still enabled for the vault
   and switch both versions to 3. Release queued requests on every exit
   and recheck access and the stored policy before serving them.
   Refresh existing sessions. After a restart or on first access to an
   idle vault, use the committed versions to determine whether activation
   is still needed. Devices [reconcile pending work](#upgrading-a-device-with-pending-work)
   when they reconnect. Activation does not wait for offline devices.

| Vault state | min_reader_version | write_version | Client action during rollout |
| --- | ---: | ---: | --- |
| Existing vault awaiting activation | 2 | 2 | Write v2 only |
| New or activated vault | 3 | 3 | Write v3 only |

Storage PUTs can outlive the coordinator operation. After activation,
reject all v2 writes, including commits on sessions opened before the
switch. A late PUT cannot publish a revision. Protect and charge outstanding
reservations until safe cleanup. A v3 restore can still reference an
authorized `whole` revision.

### Pausing sync

If v3 has a regression, stop further activations and use the existing
[`sync-pause` operation](../apps/api/src/server/modules/sync/http/admin-routes.ts)
on affected vaults. Close their sync sockets and reject both reads and
writes with `sync_paused`, including downloads, history and restores.
Recheck the pause before publishing a revision. Let storage operations
already in flight settle safely. Keep local edits and journals intact.
Unaffected vaults continue using their selected writer.

The [token service](../apps/api/src/server/modules/sync/access/service.ts)
currently lets clients clear manual pauses with `resumeSync`. Identify
rollout incidents in the existing `sync_pause_reason` and keep the pause
in force until an operator calls `sync-resume` after the fix. Preserve
repair pauses. Never downgrade an activated vault to v2.

The [plugin](../apps/obsidian-plugin/src/app/plugin-controller.ts)
disables automatic sync on `sync_paused`. Affected users re-enable it
after recovery. Routine activation therefore queues requests without
sending `sync_paused`.

### Upgrading a device with pending work

Upgrading the app alone keeps the vault's writer unchanged. Once the
device observes v3 activation, reconcile pending v2 work before sending
new writes for that entry. This also applies after an offline upgrade.
Authenticate existing records, preserve the original edit base and
recheck local changes under lock. Persist the replacement plan or
confirmed outcome before retiring the old record.

| State at activation | Action |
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
or submit a v2 mutation to probe its status after activation. If a source
or key is unavailable, retain the work and continue with independent entries.

### Retiring the v2 writer

Remove the temporary writer in a later release once all of these hold.

- All supported deployments can activate existing vaults, including idle
  vaults and self-hosted installations upgrading directly from v2.
- The staged rollout has completed. Verify that no active vault still
  needs v2 writes and no unresolved v2 upload needs the old handlers.
- Compare sync failures, stuck edits and conflicts with the pre-rollout
  baseline. Resolve outstanding v3 regressions. The
  [upgrade checks](#implementation-checks) must pass on desktop, mobile
  and CLI with the v2 writer disabled.

Remove legacy PUTs, v2 upload preparation, retry and repair dispatch,
and v2 file size admission from clients. A client without that writer
keeps edits pending on a vault still reporting `writeVersion = 2` and
shows that activation is required. Retire server-side v2 write handlers
only after draining legacy operations. Keep the migration path, accounting
and GC.

Retain [v2 reads](#legacy-reads), metadata authentication and old keys
for current files, history and recovery. The [merge cache](../crates/sync-runtime/src/pull/payload/download.rs),
[merge journal](../crates/sync-runtime/src/pull/payload/merge.rs) and
[replacement backup](../crates/sync-runtime/src/recovery/host/install.rs)
also use v2 encryption. Separate encrypted local snapshots from upload
buffers. Move new snapshots to a versioned, authenticated local format
before removing the v2 encoder. Never upload recovery ciphertext. Keep
decoders for existing records.

### Later transport improvements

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
Measure memory and throughput on devices before activation.

For the [page encoding](#page-reuse) test vector, repeat one record 1,024
times. Use block ID `00000000-0000-4000-8000-000000000001`, length
8,388,608 and the raw SHA-256 of that many zero bytes. The CBOR prefix is
`82 01 59 d0 00`. The 53,253-byte plaintext must have this `pageDigest`
regardless of parent or position.

```text
8d19a69deef8fae08cc62bd0f270b97a1cf2565ff5bba65a47257f1f6766a8f1
```

For a [small PUT batch](#small-block-put-batches) framing vector, use
two descriptors. Assign their eight UUIDs in wire order from
`00000000-0000-4000-8000-000000000001` through
`00000000-0000-4000-8000-000000000008`. Set base revisions to 0 and 1.
Use 32 bytes of `00` and 33 bytes of `01` as synthetic bodies and include
their raw SHA-256 digests. These placeholders exercise framing only.
The request starts with `53 42 54 31 00 02`, occupies 287 bytes and has
the following SHA-256.

```text
9206c0d5799af4faf9323b8601bcab43d4eaf4cd2703f25bb7fc7eecb3c479ee
```

### Small PUT request model

With the draft 32-byte block overhead, a 2 KiB note uses 2,080 ciphertext
bytes and a 108-byte descriptor. A full 32-item request occupies 70,022
bytes. For 1,000 independent new notes with full batches except the last,
the initial limits give these client PUT counts. Exclude retries, commit
messages and all HTTP headers.

| Plaintext per file | Individual | Desktop and CLI | Mobile |
| --- | ---: | ---: | ---: |
| 2 KiB | 1,000 | 32 | 63 |
| 32 KiB | 1,000 | 33 | 143 |
| 64 KiB | 1,000 | 67 | 334 |

All cases still write 1,000 storage objects. The 2 KiB desktop case adds
108,192 bytes of binary framing. Early flushes increase request counts.
Measure time to first committed note, p95 edit latency, total drain time,
batch occupancy, peak memory, coordinator calls and storage PUTs with
batching enabled and disabled. Include slow storage, mixed attachments,
high network latency and a single priority edit during initial sync.
Tune the proposed caps and flush interval on real devices before release.

### Implementation checks

The following checks belong to the implementation PR. Use synthetic
metadata, bounded fixtures and simulated storage responses on Cloudflare
and Node. A physical 1 TB test vault is unnecessary.

- Upgrade populated 0009 databases using the bundled and filesystem
  migrations. Verify the three new tables, preserved v2 policy, unchanged
  keys, limits and counters, and ordered purge with foreign keys enabled.
  Create a fresh vault at launch and verify its first policy is `(3, 3)`.
- Test both vault versions with the first v3 plugin, a newer release
  and the preceding release. Accept the first two. Reject the older
  plugin and missing identities with `4406` before `hello_ack`. Repeat
  on reconnect, with sessions open at launch and on Durable Object wake.
  Verify changing the plugin minimum leaves the CLI minimum unchanged.
- Exercise every [rollout state](#rollout-sequence) on the plugin and CLI.
  On the same server, sync an existing v2 vault and a new v3 vault.
  Verify each uses only its selected writer across reconnects and retries.
  Reject a server below the API minimum even with the v2 writer present.
  Missing or invalid policy must block new writes.
- Activate during a v2 PUT, then complete the old request. Reject v2
  publication over both existing and new sessions. Check queued reads
  and writes after a successful switch and a drain timeout. Neither
  should disable automatic sync. Force a v3 upload failure and assert
  zero v2 writes. With the v2 writer removed, verify that unactivated
  vaults retain their queued edits.
- [Pause sync](#pausing-sync) during a transfer. Verify socket closure,
  rejection of new reads, history queries and writes, and no publication
  by in-flight work. Verify other vaults still sync and a token request
  with `resumeSync` cannot clear the incident pause. Resume after the fix
  and re-enable sync on the plugin. Check that the writer is unchanged,
  local edits survive and a repair pause cannot be cleared manually.
- Upgrade offline devices with each [pending state](#upgrading-a-device-with-pending-work).
  Interrupt recovery before and after each durable change. Include a lost
  v2 reply followed by another edit, an ambiguous restore and an evicted
  retry cache. Verify no duplicate revisions, lost edits or premature
  checkpoint advances. Replay old encrypted journals with the v2 writer removed.
- Read, rename and restore a `whole` revision without uploading content.
  Check that the root ID and ciphertext stay unchanged and the new revision
  authenticates the reference. Edit it to produce a `block` or `manifest`
  and verify the original remains readable through `before_v3` history.
- Exercise every plan before and after activation. Check initial and updated
  policies, reconnects and a plan change. Allow files above former caps
  within quota. Requeue only size-blocked edits. Check quota and format
  failures separately.
- Compare manifest uploads from stable snapshots and sequential sources.
  Count bytes reread after planning. Change the source between passes and
  verify that the stale plan cannot publish. Check cancellation, a lost
  cancellation response and expiry with outstanding storage I/O.
- Download `A X C D` over an installed `A B C D`. Require one block GET
  for X plus metadata with verified local ranges. Test shifted offsets,
  repeated IDs, a corrupt range, unavailable range reads, a changed source,
  key rotation and a concurrent local edit. Verify identical output and
  conflict handling with reuse disabled.
- Repeat the [membership model](#manifest-history-cost) with history expiry
  and cancelled uploads. Check that replay, late-page resume and bounded
  detachment use the primary key. Verify reverse lookup and per-parent
  uniqueness with the same reverse index. Test capacity rejection with
  enough space left for cancellation, reads and GC.
- Trace a block root upload on established connections. Require one
  transfer PUT and one WebSocket commit round trip, matching v2. Count
  one storage PUT for a new block and zero for reuse. Test an empty file,
  a small note and an 8 MiB root. Confirm manifests still require explicit
  sealing and that one commit can batch both root kinds.
- Run the batch vector on Rust, Wasm, Cloudflare and Node. Check exact
  body and item limits, fragmented input, early EOF, duplicate IDs,
  trailing bytes and a corrupt item. Require zero reservations for an
  invalid frame and independent results for an invalid item checksum.
- Fill the batch queue with fewer workers than the item limit. Force
  timer, memory and end-of-work flushes. Stall a storage write until the
  deadline. Verify bounded queues, priority bypass and recovery of both
  pending and unstarted items. Test singleton latency, mobile fallback,
  a disabled route, token renewal and a mid-request policy change.
- Lose the response after a subset of writes. Restart and reconcile by
  ID. Mix a sealed item, a pending write, a checksum failure and a quota
  stop. Verify one charge per object, no duplicate seals, ordered commits,
  no checkpoint gaps and preservation of a newer local edit. Retry an item
  via the single route and reject a changed fingerprint in either direction.
- Trace a direct block download with known revision metadata. Require one
  client GET, no lease requests and one storage GET on a cache miss. Cover
  empty files, small notes and 8 MiB blocks. Verify that a manifest root
  and its children still require a valid device lease.
- Stream the same block twice while its last history reference expires.
  Cancel one GET and verify the other remains protected through renewal
  and final body delivery. Reject a new GET for the expired revision.
  Test storage failure, failed renewal, crash recovery and duplicate
  release. Stall a response beyond the GC grace period under quota pressure.
  Check that GC reconsiders the block after the last lease ends.
- Lose the block PUT response before and after sealing. Retry across a
  restart, reject changed metadata or checksums and verify one reservation
  and one charge. Interrupt the body or cancel during storage I/O and
  verify that no incomplete transfer can seal or publish.
- Verify empty input produces a 32-byte authenticated block and deletion
  produces no root. Reject empty children, one-record manifests, page
  roots, mixed root children, nested pages, block parents, mismatched
  root kinds and v2 access to v3 objects. Test 256 and 257 occurrences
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
- Run the [page reuse example](#page-reuse) on native Rust and Wasm. Verify
  identical page bytes, IDs, ciphertext and storage generations after a
  move. Check the section 7 counters and PUT counts. Read M12 after removing
  M10 and M11. Verify identical file contents with a writer that always
  creates fresh pages.
- Reject swapped page bodies, altered descriptors, duplicate page IDs in
  one root, invalid coverage and missing or extra block edges. Test a
  short final page moved before a full page. A lease on M11 cannot read Q
  through shared P. Reject page reuse across entries or content key versions.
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

The SQL defaults of `2` preserve existing coordinator rows during migration.
At v3 launch, [vault initialization](../apps/api/src/server/engine/adapters/sqlite/coordinator-state-store.ts)
must explicitly insert `min_reader_version = 3` and `write_version = 3`
for a new vault. Existing vaults follow the
[activation sequence](#rollout-sequence), even on a delayed first open.

```sql
ALTER TABLE blobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'whole'
    CHECK (kind IN ('whole', 'block', 'manifest', 'page'));
ALTER TABLE blobs ADD COLUMN owner_entry_id BLOB;
ALTER TABLE blobs ADD COLUMN cipher_sha256 BLOB;
ALTER TABLE blobs ADD COLUMN io_until INTEGER;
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
ALTER TABLE coordinator_state ADD COLUMN min_reader_version INTEGER NOT NULL DEFAULT 2;
ALTER TABLE coordinator_state ADD COLUMN write_version INTEGER NOT NULL DEFAULT 2;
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
    restore_source_revision INTEGER CHECK (restore_source_revision > 0),
    revision INTEGER NOT NULL CHECK (revision > 0),
    cursor INTEGER NOT NULL CHECK (cursor > 0),
    expires_at INTEGER NOT NULL CHECK (expires_at >= 0),
    PRIMARY KEY (local_vault_id, mutation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX idx_receipt_expiry ON mutation_receipts(expires_at);
```
