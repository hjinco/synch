# Sync Format

This page describes the deployed format. See the
[file storage proposal](sync-content-layout.md) for the planned separation
of file revisions, encrypted blocks and content-defined chunking.

## Encrypted blob envelopes

Sync blob transport and storage use binary request/response bodies:

- The Obsidian plugin uploads encrypted blob bytes to `PUT /v1/vaults/:vaultId/blobs/:blobId`.
- The API streams those bytes directly into R2.
- Downloads return the R2 object body directly.

All file blobs use the v2 binary envelope. The format is fixed and is not
selected per vault. The `syncFormatVersion` response field is retained only
for compatibility with older plugin versions.

## v2 binary envelope

The v2 blob envelope is binary:

```text
offset  size  value
0       4     magic bytes: 0x53 0x59 0x4e 0x42 ("SYNB")
4       1     binary envelope version: 0x02
5       12    AES-GCM nonce
17      rest  AES-GCM ciphertext, including the authentication tag
```

The v2 HKDF info and AES-GCM additional authenticated data use version `v2`.

## Metadata envelopes

Metadata envelopes remain in the v1 JSON format. This is a separate metadata
envelope version and does not select or represent the file blob sync format.
The v2 binary envelope applies only to encrypted file blob payloads.

## Compatibility checks

The [format tests](../packages/sync-client/src/sync/crypto/compatibility.test.ts)
use fixtures from commit `48f0f650`. They read archived v1 metadata and v2
blobs and compare new output with the recorded bytes. The native multi-read
case compares a digest of the entire envelope. Only these tests replay the
recorded nonces with a test key. Production encryption generates fresh nonces.
Keep these fixtures when introducing another format.

## Entry-state blob sizes

`entry_states_listed.entries[].blobSize` reports encrypted envelope bytes from
the server's blob record. It is null for deleted entries or unavailable blob
records. Older servers omit the field; clients treat both null and omission as
unknown size and retain parallel downloads with post-receipt byte accounting.
Clients validate a supplied size against the received body, then perform the
same AEAD authentication and plaintext hash checks as before. The field is a
resource-admission hint, not an authenticated content claim. No envelope format
change or plaintext disclosure is required.
