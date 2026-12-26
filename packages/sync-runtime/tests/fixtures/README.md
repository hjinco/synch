# Sync compatibility vectors

Run `pnpm -C packages/sync-runtime test`,
`pnpm -C packages/vault-crypto test` and `pnpm test:rust`
from the workspace root. The TypeScript suite checks the Wasm build and
the Rust suite checks the native primitives.
Other clients can read the same UTF-8 JSON files directly.

All keys, tokens, passwords, and nonces here are public test data.
Replay fixed nonces only in tests. Keep archived outputs when adding formats.

## Admission measurements

[admission.json](admission.json) pins the complete set of local numeric fields
for native and Wasm. Finish a 100-byte request before enabling measurements.
Retain 7 bytes, enable again through a peer and retain 3 more. Queue a 512 MiB
request followed by 1 byte, then cancel both before release.
An independent budget stays idle throughout.
Run `cargo nextest run --locked -p sync-resources` for byte admission, scheduling
and transfer queues.

## Encryption

Run `cargo nextest run --locked -p sync-content` to exercise the native vectors,
upload preparation, verified downloads and v2 upload response handling.

[crypto.json](crypto.json) includes envelopes captured from commit
`48f0f650`. Decode binary fields with standard Base64. Derive each 32-byte
key with HKDF-SHA-256, an empty salt, and the UTF-8 bytes of `info`.
Both formats use AES-256-GCM with a 12-byte nonce and a 16-byte tag.

- For metadata, serialize the plaintext as compact UTF-8 JSON in the recorded
  field order. Join `synch.sync-metadata`, `v1`, entry ID, decimal revision,
  operation, and blob ID with LF for authenticated data. A null blob ID
  contributes an empty final field. Compare the decrypted value and reproduce
  the envelope with its recorded nonce.
- For binary blobs, join `synch.sync-blob`,
  `v2`, and the blob ID with LF for authenticated data. Compare the entire
  envelope byte for byte. Reject each `invalidBlobs` case before using plaintext.
- For `largeBlob`, repeat `fillByte` for `length` bytes. Compare the SHA-256
  digest of the complete encrypted envelope with `envelopeSha256`.

[wrap-key.json](../../../vault-crypto/fixtures/wrap-key.json) uses Argon2id
with a UTF-8 password and a Base64 salt. Compare the 32-byte result with
`keyBase64`. The small memory cost keeps this test fast. Production settings
live in [kdf.ts](../../../vault-crypto/src/kdf.ts).

## V3 content vectors

[v3.json](v3.json) pins the native and Wasm formats independently of
the legacy fixtures. The [shared test](../../../../crates/sync-content/tests/support/v3.rs)
uses UUIDs of the form `00000000-0000-4000-8000-0000000000xx` with the
last byte in hex. Vault `0a` uses content key version 7 and metadata key
version 9. Each test nonce repeats the given byte 12 times.

| Nonce byte | ID | Input | Expected output |
| --- | --- | --- | --- |
| 1 | 03 | Empty block | `empty` |
| 2 | 02 | UTF-8 `synch` followed by LF | `block` |
| 3 | 0b | Revision 42, upsert `메모.md`, block 02 | `revision` |
| 4 | 04 | Two occurrences of block 01, each 8 MiB of zeros | `manifest` |
| 5 | 05 | 1,024 occurrences of block 01 | `pageDigest` and `pageCipherDigest` |
| 6 | 07 | Page 05 at offset zero | `pagedManifest` |
| 7 | 08 | Page 06 followed by page 05 at offset 8 GiB | `movedManifest` |

The last two roots use synthetic whole-file digests of 32 bytes filled
with 0 and 5 respectively. Pages 05 and 06 have the same ordered records
and digest. Page 05 uses the same ciphertext in both roots.

Use HKDF-SHA-256 with empty salt, 32 output bytes and UTF-8 info
`synch:v3:{role}:{vault}:{version}:{id}`. Use canonical lowercase UUID
strings and decimal key versions here. The revision ID in the derivation
is the entry ID. Encrypt with AES-256-GCM and a 16-byte tag.

Use deterministic CBOR for the arrays below. Encode UUIDs and SHA-256
digests as 16- and 32-byte strings, integers in their shortest unsigned
form, and roles, operations, root kinds and paths as text. Use nulls for
absent fields. Reject trailing bytes and noncanonical encodings.

- Revision AAD is `[3, "revision", 2, vault, entry, revision, op, metadataKeyVersion, rootKind, rootId]`.
  Encrypt `[path, contentKeyVersion, length, digest]`. The JSON envelope
  contains `version` (2), `keyVersion`, `nonce` and `ciphertext` in that order.
  Use standard padded Base64 for the nonce and ciphertext including tag.
- Binary objects start with the three ASCII bytes `S3B`, `S3M` or `S3P`
  followed by byte 1. These four bytes form the prefix. Append the nonce,
  ciphertext and tag. The common context is `[3, role, prefix, vault, contentKeyVersion, id]`.
  Encode the prefix as a byte string. Roles `manifest` and `page` use the
  common context as AAD. Role `block` uses `[commonContext, length, 0]`.
- The manifest plaintext is `[1, 1, contentKeyVersion, length, digest, count, kind, packed]`.
  The first two fields are the manifest and partition versions. Kind 0 packs
  blocks. Kind 1 packs page descriptors. Page plaintext is `[1, packed]`.
  Each packed field is a single byte string. Concatenate block records
  `id | length:u32 | digest` or descriptors
  `id | firstOrdinal:u64 | firstOffset:u64 | count:u32 | pageDigest` in order.
  Use big-endian integers and raw UUID and digest bytes. The page digest
  covers the entire encoded plaintext and excludes placement.

The replay also changes IDs, root kinds, keys and page placement. A page
must still open at another valid offset under the same ID. See the
[partition tests](../../../../crates/sync-content/tests/partition.rs)
for the exact FastCDC inputs and [v3.json](v3.json) for the packed page digest.

## Stored entries

[entry-record.json](entry-record.json) is shared by the Rust serialization test
and the TypeScript binding test. The remote path has an index key. The absent
local path has no key. Rust preserves the unknown legacy field on round trips
and omits the old null pending fields when rewriting the record.

## Replication

[replication.json](../../../../apps/api/test/fixtures/replication.json) interleaves commits with bounded entry listings.
The native test server and the API SQLite coordinator replay the same steps.
The vectors check per-entry retries, duplicate IDs within a batch, stale revisions,
deletion, recreation and cursor bounds. They omit timestamps and error wording.

```sh
cargo nextest run --locked -p sync-runtime replication_contract
pnpm -C apps/api exec bun --no-env-file test ./src/server/engine/adapters/sqlite/replication-contract.test.ts
```

## Realtime sessions

[realtime.json](realtime.json) records a handshake and a commit with an
interleaved cursor notification. Check the connection URL and subprotocols.
Compare ordinary messages as JSON and map sample request IDs to the IDs
generated by the client. Deliver the push before the commit reply.

Compare the heartbeat strings byte for byte. The Cloudflare coordinator
matches the complete request text for its automatic response.

## Planning and conflicts

[decisions.json](decisions.json) pairs inputs with expected decisions.
Preserve Unicode, byte order marks, and line endings in merge cases.
Run `pnpm test:rust` for the [pull window vectors](../../../../crates/sync-runtime/src/transfer/v2/pull/tests.rs),
[push queue vectors](../../../../crates/sync-runtime/src/transfer/v2/push/queue/tests.rs),
and [other native decisions](../../../../crates/sync-runtime/src/test_support/decisions.rs).
The runtime tests exercise the bundled Wasm bindings through the host.
