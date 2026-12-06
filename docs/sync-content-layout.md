# File storage for block reuse and content-defined chunking

**Proposed design, 2026-12-04.** The shipping [sync format](sync-format.md)
still stores each file in one v2 blob. This proposal changes no wire bytes,
database rows, vault settings, or client requirements today.

## Decision

Keep one immutable content reference per live entry revision and retained
version. It can identify a complete v2 blob or an encrypted manifest. A manifest
lists independently encrypted blocks in file order. Each version can be read
without fetching an earlier version.

Choose the layout when writing new content. Start with whole files. Later, try
fixed-size blocks for large files. Content-defined chunking (CDC) can then
change where the writer cuts blocks without changing how readers restore them.

| Choice | What it solves | Cost |
| --- | --- | --- |
| One object with resumable transport | Interrupted transfers, simple retention | Editing still replaces the object. The current v2 tag covers the entire file. |
| One manifest per file, including small notes | Uniform block reuse | Extra reads, writes and references even for a one-block note |
| Whole files plus optional manifests (chosen) | Keeps small notes cheap and supports reuse across large revisions | Two read paths and reference tracking on the server |

Transport parts, file blocks and disk read buffers have independent sizes.
A multipart upload can carry either object type. Splitting a v2 upload alone
does not give a reader independently authenticated byte ranges.

## What the sync runtime sees

The following sketches describe the target contract. Introduce each variant
only when its reader, persistence and tests exist.

~~~ts
type ContentRef =
  | { kind: "whole-v2"; id: BlobId }
  | { kind: "manifest-v1"; id: ManifestId }

type Partition =
  | { kind: "fixed-v1"; bytes: number }
  | { kind: "cdc-v1"; profile: CdcProfile }

type WritePlan =
  | { kind: "whole-v2" }
  | { kind: "manifest-v1"; partition: Partition }
~~~

Use distinct opaque IDs for roots and blocks. Deletion stays an entry operation.
An empty file is valid content. A revision can reuse the same root after a
rename or restore. The whole-file SHA-256 remains the identity used for local
change detection, merge and final verification. Keep it inside encrypted
metadata on the wire. It is independent of layout.

The [sync runtime](../packages/sync-runtime/README.md) checks revisions,
resolves conflicts and publishes changes.
A content service owns the conversion between file bytes and a reference.
For example, the successful paths would look like this in pseudocode.

~~~text
staged = content.stage(source, expectedHash, priorRoot, mutation, budget, signal)
entries.commit(mutation, staged.ref)

install = recovery.begin(target, expectedLocalState)
content.readVerified(remote.ref, remote.hash, install, budget, signal)
install.publishIfUnchanged()
~~~

- Stage returns a publishable reference only after verifying the source and
  completing all required uploads. Preserve distinct changed-source, quota,
  file-limit, cancellation and retry outcomes. Stage must return the same
  root that the queued mutation names.
- Read writes into a private, reversible destination. Only successful verification
  permits installation. The caller retains the journal and path race checks.
  Text merge and history preview can request bounded materialization separately.
- A partitioner consumes a byte stream and emits bounded, ordered plaintext
  spans. It has no vault, network, crypto or revision state. Reads follow the
  stored lengths and IDs. They never run the partitioner.

## Current boundaries and next changes

| Owner | Responsibility |
| --- | --- |
| [Mutation builder](../packages/sync-runtime/src/state/mutation/build.ts) | Keep allocating or reusing the root before encrypting revision metadata. Persist the reference and sealed metadata together. Later, select a layout here for changed bytes and persist its write plan in the same operation. |
| [Upload staging](../packages/sync-runtime/src/content-storage/stage.ts) and [payload preparation](../packages/sync-runtime/src/content-storage/payload.ts) | Reserve memory, verify the queued hash, handle retry reuse and stage the v2 object. Push owns mutation ordering and decides when to retain a Markdown base. |
| [Verified reads](../packages/sync-runtime/src/content-storage/read.ts) | Pull, history preview and config restore share downloads. Recovery verifies local journal ciphertext offline. Callers decide when to cache or install verified bytes. |
| [Client state](../packages/sync-runtime/src/store/records.ts) and [restore](../packages/sync-runtime/src/history/restore.ts) | Translate existing live, base, dirty and historical blob references at persistence and protocol boundaries. Keep null and deletion semantics. Restore rebinds metadata to the new revision. |
| [Content runtime](../packages/sync-runtime/src/content/content-runtime.ts) and host adapters | Own bounded reads, byte reservations and cancellation. Expose host support for staged installation. Keep existing v2 whole-buffer costs visible. |
| [Vault crypto](../packages/vault-crypto/src/crypto.ts) | Own envelope versions, key separation, authenticated context and encoded size calculation. Preserve v2 test vectors. |
| [Vault engine](../apps/api/src/server/engine/README.md) | Keep entry commits and history independent of object layout. Centralize availability, pinning and accounting behind the existing storage transaction boundary. |

The first client refactor uses these boundaries with v2 only. Push reserves
memory before watching state and holds it through commit. Recovery can open a
journal without a network client. The wire protocol, database and authenticated
metadata still use the original `blobId`. Introduce typed roots when there is
a second readable layout.

## Manifest and block format

A future manifest authenticates its format, vault context, immutable root ID,
total plaintext length, whole-file digest and ordered list of block IDs, lengths
and digests. Include the writer profile as a hint for subsequent edits. Readers
can ignore unknown partition profiles when the manifest format is supported.
Reject unknown content formats. Bound counts, lengths and arithmetic before
allocating. Define canonical encoding, maximum manifest size and crypto test
vectors before enabling writes. Reject unsupported sizes explicitly.

Use random vault-scoped object IDs. The first reuse policy compares against
the previous version of the same file under the same key generation. Match
plaintext digests and lengths locally. Reuse authenticated ciphertext unchanged.
Never expose plaintext fingerprints as object names or deduplicate across
vaults. Re-encrypt when moving to a different key domain.

**Bind the bytes and their position separately.** The existing
[memory safety rules](sync-memory-safety.md) require identity and position
authentication. For a reusable object, bind the block envelope to its immutable
ID, vault, role, format and internal frame index (zero for one frame). Use
separate encryption domains for blocks and manifests and a fresh nonce for
every encryption under a key. The authenticated manifest binds each occurrence
to its file root, ordinal and length. Authenticated revision metadata binds
the root kind and ID to the entry, revision and operation. This allows a block
to move after insertion while detecting substitution, reordering and truncation.
Review and test this two-level binding before shipping a new format. Leave
the v2 context untouched.

For a range read, verify the manifest and each requested block before exposing
its bytes. Only a complete verified read can mark the local file synced.

## Publication, retention and recovery

Extend the [vault schema](../apps/api/src/server/db/do/index.ts) additively
when manifest support ships. Store a typed root on current entries and retained
versions. Keep one physical object record per vault and ID. Add an immutable
manifest-to-block membership table with a reverse index and occurrence counts.
For example, two revisions can share three blocks.

~~~text
revision 7    M7 -> A B C D
revision 8    M8 -> A X B D
~~~

After revision 7 expires, only M7 and C become candidates for deletion, assuming
no other pins. B moved from position two to three without requiring a new copy.
Restoring revision 7 while retained can point a new revision at M7.

The server cannot decrypt the manifest. The writer submits the unordered
membership counts alongside it. This reveals block sizes, multiplicity and
reuse within the vault. Clients compare that declaration with the authenticated
list before accepting a version. Only the encrypted list determines order.
The server checks vault access, object existence, type and limits. It cannot
prove the writer described the plaintext truthfully.

1. **Stage.** Reserve quota and pin new and reused objects under an expiring
   upload session. Persist progress by mutation, root and object ID. Resume
   only after checking source identity and remote availability. Retry identical
   ciphertext under the same ID. Allocate a fresh ID for new ciphertext.
   If a sealed root must change, first resolve any ambiguous commit by replay
   or reconciliation. Queue a new mutation and reseal its metadata.
2. **Seal.** Verify the source digest against the queued hash and recheck file
   identity. If it changed, discard the plan and queue the latest edit. Upload
   the encrypted manifest and finish its membership declaration. Batch large
   declarations privately before sealing. A sealed root is immutable.
3. **Publish.** Check object availability outside SQLite while pins hold.
   In one vault transaction recheck access, pins, sealed state, limits,
   base revision and mutation replay. Update the entry, history, durable pins,
   accounting and cursor together. Release staging pins after ownership
   transfers. Broadcast only after commit. A lost acknowledgement can replay
   the same mutation. A competing edit follows existing conflict handling.
4. **Install.** Fetch missing objects with bounded concurrency. Verify, assemble
   and check the complete digest. Recheck local edits before replacement.
   Keep the original recoverable across interruption. Preserve the
   [gap-free pull checkpoint](sync-cursor-checkpointing.md). Missing or corrupt
   content leaves the old file intact and the failed revision unapplied.
5. **Collect.** Current entries, retained history and active transfers pin roots
   and their members. Pin in-progress reads or restart against a fresh revision
   on expiry. Expire abandoned sessions. Claim unreachable objects transactionally
   before external deletion so a concurrent commit cannot repin them. Retry
   failed deletes. Release physical accounting once per removed object.
   Apply the same reachability rules to repair, purge and normal collection.

Track three sizes separately. Physical quota counts each stored ciphertext
once, including manifests and staged reservations without double charging.
The file limit counts referenced payload bytes with multiplicity and format
overhead under an explicit versioned policy. Memory admission counts active
buffers. Preserve legacy `blobSize` and v2 limits. A tiny manifest must never
let a large file bypass admission or file limits.

Keep plaintext out of persistent sync caches. Journal encrypted objects or
durable local references with pins that survive restart. Require a tested
bounded source and recoverable destination before enabling large transfers
on a host. Surface an unsupported transfer without overwriting a file or
silently allocating the whole file. Reserve capacity for small pending files.

## Switching to CDC

Try fixed boundaries first. Treat 8 MiB blocks and a 16 MiB layout threshold
as benchmark candidates only. Select a write plan on new or edited content
and persist it for retries. Leave unchanged files, renames and restores alone.

A CDC profile fixes the algorithm version, minimum, target and maximum lengths,
window or table parameters, cut rule, reset behavior and final-tail rule.
Publish deterministic fixtures across desktop and mobile. Different input
buffer boundaries must yield identical cuts. Resume from a reproducible
boundary or rescan. A rolling fingerprint selects cuts only. Verify reuse with
a cryptographic digest.

An insertion near the start may shift every fixed boundary. CDC can recover
matching spans downstream. The first switch from fixed to CDC can rewrite
most blocks. Keep the prior profile for existing files unless measurements
justify conversion. Readers can mix old and new versions indefinitely.
Budget for a full local scan even when the upload is small.

## Rollout and release checks

1. **Isolate v2.** Run existing crypto, client, plugin and server tests. Compare
   golden wire bytes, metadata context, legacy journals, restore, conflict,
   quota, retries and cursor behavior. No database migration in this step.
2. **Ship readers first.** Add typed roots to protocol, local persistence,
   journals and history. Decode legacy records as whole only in their defined
   legacy schema. Test mixed history, offline replay and interrupted upgrades.
   A client encountering an unknown layout must stop safely before advancing.
3. **Gate writers per vault.** Default to v2. Before the first manifest, require
   a server-enforced minimum reader capability, including on reconnect,
   existing sessions, HTTP and restore. Drain or reject incompatible clients
   with an upgrade message. A client-side flag alone cannot protect old devices.
   Keep the gate while any manifest remains reachable. Disabling new writes
   leaves readers, retention and repair active. Downgrading requires verified
   conversion of all reachable roots and reconciliation of offline clients.
4. **Enable fixed blocks on supported hosts.** Test empty files, repeated
   blocks, exact boundaries, rename, deletion, expired history, concurrent GC,
   duplicate commits, quota exhaustion, missing blocks and crashes at every
   publication and installation step. Tampering with position, length, vault,
   identity or membership must fail safely. Verify fresh-device restore.
5. **Evaluate CDC separately.** Use the [sync benchmarks](../benchmarks/sync/README.md)
   on small notes, large append-only files, prefix insertions, random overwrites
   and complete rewrites. Compare v2, fixed and CDC for peak memory, time to
   visible sync, bytes read and transferred, request counts, retained storage
   and small-file latency under load. Test interrupted transfers and real
   mobile hosts. Choose defaults from those results.
