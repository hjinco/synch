# Client transfer optimizations

**Proposal · 2026-12-14** · Follow-up to [Synch v3](sync-v3.md).

The first v3 writer already reuses verified blocks on upload. These three
optimizations can ship independently on clients using the same protocol,
server schema and encrypted formats. Keep the [memory limits](sync-v3.md#4-working-memory)
and the existing rules for keys, ownership, retries and recovery.

## Local block reuse

For a manifest download, use the installed revision as an optional source.
Acquire the normal read lease and verify the target revision, manifest,
pages and membership even for blocks obtained locally. An authenticated earlier block root or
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
   [in v3](sync-v3.md#interruption-and-installation) even when no block GETs were needed.

This saves network traffic while retaining the full staging space and
verification work. A reader needs neither FastCDC nor a persistent copy
of each block. Keep the single GET path for direct roots.

## Selective reads during upload

Keep the [first sequential pass](sync-v3.md#upload-by-root-kind) for
partitioning and the complete file digest. When the host provides a stable
snapshot and bounded random access, use the planned offsets to reread only
missing blocks on the second pass. Verify each range against its planned
length and SHA-256 before encryption. Revalidate the source before commit.
Cancel and replan if its identity changes.

Keep the sequential second pass for hosts without these guarantees.
Measure local bytes read separately from bytes uploaded. Both paths must
reach the same cuts and upload only missing blocks.

## Page reuse

The first writer creates fresh pages. Later writers can reuse immutable
pages under the [Manifest v1 rules](sync-v3.md#page-format-and-compatibility).
Readers and servers already support these references. Keep fresh pages as
a fallback when no verified candidate exists.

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

Declare only a reused page's ID and reuse metadata under the new root.
Its existing edges protect all child blocks. Journal the decision before
sending any declarations. Preserve page IDs on retry. If the server
rejects reuse, follow the [reservation rules](sync-v3.md#upload-progress-and-publication).

For the example above, assume 2,048 distinct blocks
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
If two pages share a block, each page has an edge but vault usage counts it once.

### Manifest history cost

For 4,096 distinct blocks in four full pages, a one-page edit adds 4 root
edges and 1,024 block edges. Preserving all four pages adds 4 edges.
Rewriting all pages adds 4,100. With a single page, changing any record
rewrites the entire page. Insertions can shift page boundaries even when
most block ciphertext survives.

The SQLite 3.53.0 model compares a flat layout with the
[v3 schema](sync-v3.md#per-vault-sqlite) using page reuse. Sum `dbstat.pgsize` for the membership table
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
declaration requests, down from 101 with fresh pages. A first upload
still needs 101. Downloaders must verify each page's membership even
when they can reuse local file bytes.

The replay flag adds some overhead when no pages are shared. Replacing
all 4,096 blocks in each of 10 versions yielded 41,000 edges in both
layouts, using 3.48 MiB flat and 3.50 MiB hierarchical.

## Implementation checks

- Compare manifest uploads from stable snapshots and sequential sources.
  Count bytes reread after planning. Change the source between passes and
  verify that the stale plan cannot publish. Check cancellation, a lost
  cancellation response and expiry with outstanding storage I/O.
- Download `A X C D` over an installed `A B C D`. Require one block GET
  for X plus metadata with verified local ranges. Test shifted offsets,
  repeated IDs, a corrupt range, unavailable range reads, a changed source,
  key rotation and a concurrent local edit. Verify identical output and
  conflict handling with reuse disabled.
- Run the [page reuse example](#page-reuse) on native Rust and Wasm. Verify
  identical page bytes, IDs, ciphertext and storage generations after a
  move. Check the example counters and PUT counts. Read M12 after removing
  M10 and M11. Verify identical file contents with a writer that always
  creates fresh pages.
