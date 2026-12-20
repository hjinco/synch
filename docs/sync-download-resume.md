# Resuming manifest downloads

**A06 · 2026-12-18** · [Sync optimization backlog](sync-optimization.md#transfers)

Retain a verified prefix of an interrupted manifest download to avoid
fetching those blocks again. Keep the existing server API, ciphertext
format and read leases.
Direct `whole` and `block` downloads still restart with a single GET.
Upload recovery and installation recovery remain independent.

## Checkpoint and restart

1. Use private staging excluded from sync. Bind the journal to the vault,
   entry, revision, root, key versions, intended destination, expected local
   state and staging file identity. Store no plaintext in the journal.
2. After authenticating and writing complete blocks, persist the contiguous
   byte offset and next block occurrence only after those bytes are durable.
   Count repeated occurrences separately. Never checkpoint a partial block.
3. On restart, recheck the active vault and local edit base. Acquire a fresh
   [manifest lease](../crates/sync-runtime/src/application/blocks/manifest/lease.rs) for the exact revision
   and authenticate the manifest, pages and membership. A checkpoint gives
   no read authority. If the revision is unavailable, reconcile the entry.
4. Verify the staging file still belongs to this operation. Reread the
   prefix within the [runtime budget](../crates/sync-resources/src/memory.rs). Check
   each length and SHA-256 against the authenticated records, verify the
   offset lands on the expected boundary and rebuild the whole-file hash.
   Discard any uncommitted tail only if safe truncation is available.
5. Fetch from the next occurrence. Keep the lease valid through verification,
   check final length and digest, then verify that the destination still
   matches the expected local state before installing the file.

The CLI can verify a prefix with bounded reads. Obsidian desktop and
mobile must admit the **entire staging file**, including any uncommitted
tail, within the whole-file snapshot budget.
If the stage cannot fit, skip the reread and restart from the first block.
An append API alone cannot verify a saved prefix.

If prefix verification, safe rereads or safe truncation are unavailable,
restart with fresh staging. Clean up only confirmed operation-owned files.
Preserve concurrent edits and never append to an installed file. If installation
already started, resolve that journal before considering a download retry.

## Validation

- Stop after two blocks of `A B A C`. Verify the prefix locally and resume
  at the second occurrence of A. Compare the final bytes with a clean download.
- Interrupt before and after persisting each checkpoint. Test a short,
  corrupted or replaced staging file, extra bytes, disk exhaustion and a
  host that cannot safely truncate. On both plugin platforms verify an
  oversized stage triggers a fresh download without a `readBinary()` call.
- Exercise lease and history expiry, a revoked device, a superseding revision,
  key changes and local edits. Verify no unauthorized reads, premature
  applied cursor advances, duplicate installs or lost edits.
