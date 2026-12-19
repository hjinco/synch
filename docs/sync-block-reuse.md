# Selective file reads on the CLI

**A05 · 2026-12-19** · [Runtime tuning](sync-runtime.md#phase-3-tune-from-measurements)

Evaluate local block reuse on download and selective rereads on upload
independently. Keep the protocol, schema, encrypted formats and
[runtime limits](sync-runtime.md#byte-accounting) unchanged. Neither
optimization changes the [Obsidian snapshot rules](sync-runtime.md#obsidian-snapshots).

## Local block reuse

On the CLI, use the installed revision as an optional source for a manifest
download. In Obsidian, fetch the required blocks from the server. Avoid a
whole-file read just to recover a range from the installed revision.
Acquire the normal read lease and verify the target revision, manifest,
pages and membership even for blocks obtained locally. An authenticated earlier block root or
manifest for the same vault, entry and content key version can supply
candidate offsets. Save a bounded index of block IDs, offsets and lengths
with the installed revision. Use it only while it matches the installed
revision and local file identity. Skip reuse when the index or
[verified range reads](sync-runtime.md#host-capabilities) are unavailable.

1. Walk the target records in order. For each matching ID and length, read
   the candidate range from the managed file. Verify its exact length and
   SHA-256 against the authenticated **target** record before staging it.
   An offset or a previous successful install alone proves nothing.
2. Fetch and authenticate missing or mismatched blocks under the lease.
   Stop using the local source if its identity changes. A failed local
   check never grants permission to overwrite a local edit.
3. Feed every occurrence into the same whole-file hash and private staging
   file, regardless of source. Keep the lease valid through verification.
   Never patch the installed file in place. Apply the [installation checks](sync-runtime.md#host-capabilities)
   even when no block GETs were needed.

This saves network traffic while retaining the full staging space and
verification work. A reader needs neither FastCDC nor a persistent copy
of each block. Keep the single GET path for direct roots.

## Selective reads during upload

Use the first sequential pass to partition the file and compute its digest.
When the CLI can verify a stable snapshot and read bounded ranges, use
the planned offsets to reread only missing blocks on the second pass.
Verify each range against its planned length and SHA-256 before encryption.
Revalidate the source before commit. Cancel and replan if its identity changes.

Keep the sequential second pass for CLI sources without these guarantees.
Measure local bytes read separately from bytes uploaded. Both paths must
reach the same cuts and upload only missing blocks.

## Implementation checks

- Compare selective and sequential reads for the same manifest upload.
  Count bytes reread after planning. Change the source between passes and
  verify that the stale plan cannot publish. Check cancellation, a lost
  cancellation response and expiry with outstanding storage I/O.
- On the CLI, download `A X C D` over an installed `A B C D`. Require one block GET
  for X plus metadata with verified local ranges. Test shifted offsets,
  repeated IDs, a corrupt range, unavailable range reads, a changed source,
  [key rotation](sync-key-rotation.md) and a concurrent local edit.
  Verify identical output and conflict handling with reuse disabled.
