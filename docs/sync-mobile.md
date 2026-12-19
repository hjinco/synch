# Obsidian desktop and mobile file checks

**Validation plan · 2026-12-18** · [Runtime admission](sync-runtime.md#obsidian-snapshots)
and [plugin-only mobile support](sync-v3.md#11-plugin-only-mobile-support).

The same plugin reads local binary content through Obsidian's
`Vault.readBinary(file)` or `DataAdapter.readBinary(path)` on desktop and
mobile. This applies to v2 and v3. The earlier file picker proposal is
retired. Keep the original vault entry and edit base pending when the
source cannot be read safely.

## Automated snapshot checks

Run from the repository root. The first suite uses the release v2 Wasm
build. The fixed suite builds v3 separately.

```sh
pnpm build:wasm
pnpm -C tests/sync-e2e exec bun test --preload ../../scripts/test-setup.mjs --isolate --timeout 120000 --preload ./setup.mjs ./scenarios/obsidian.test.ts
pnpm -C tests/sync-e2e test:fixed
```

The [shared suite](../tests/sync-e2e/harness/obsidian.ts) runs the plugin's
`ObsidianSyncVaultAdapter` against [simulated desktop and mobile vaults](../apps/obsidian-plugin/src/test-support/snapshot-vault.ts)
with a local Node API server. It records the reader and byte length for
each call. Both protocols use fixed budgets. A separate v2 case checks
the release budget.

For one successful upload of the [4,764,300-byte fixture](../tests/sync-e2e/harness/sample.ts)
without retries, expect these whole-file reads.

| Protocol | Vault.readBinary | DataAdapter.readBinary |
| --- | --- | --- |
| v2 | 1 for discovery | 1 for upload |
| v3 | 1 for discovery | 1 shared by both blocks, 1 before commit, 1 after receipt |

The upload cases set the bulk allowance so a 1 MiB attachment fits
exactly. The attachment one byte above that limit runs alone. Both
attachments and a note must sync. The suite also checks growth after
discovery, changes while queued or reading, disappearance during a scan
and a cancelled read that retains its grant until it settles.

Both protocols round-trip a 10 MiB Markdown file with 4 MiB available for
bulk work. The v2 suite repeats the test with a binary attachment.
Restart after discovery, then edit the downloaded copy, restart again and
verify the original peer receives the edit. Check rename and deletion.
On v3, interrupt the rename after publication and verify the cursor stays
at 1 until restart. A same-length save during commit must survive receipt
processing even when the upload runs alone.

For v3 downloads, the shared suite installs a 10 MiB v2 envelope on both
simulated platforms and verifies the destination through `readBinary`.
The [fixed transfer suite](../tests/sync-e2e/fixed/transfers.test.ts)
checks a 48 MiB multi-block download, a small update over a 10 MiB base,
cancellation and retry. Check [peak charges](sync-runtime.md#download)
for normal and exclusive admission.

These checks measure calls and charged bytes. A file can grow between
the last stat and `readBinary`, so the host may allocate more than the
grant before Synch can reject the result. Measure actual memory and UI
responsiveness on devices during [V09](sync-runtime.md#phase-2-integrate-v3)
once v3 is feature complete and before release.

## Validation

Run the same cases against desktop and mobile profiles. Record the OS,
Obsidian version, adapter, WebView or Electron version, protocol and budget.
Use a test adapter that logs call counts and byte lengths without file data
or paths. Confirm actual memory peaks on devices.

- **Plugin review.** Run `pnpm lint:obsidian` and inspect the plugin bundle
  for Node filesystem imports, including lazy and desktop-only paths.
  With a desktop adapter that exposes an absolute path, verify the plugin
  still uses only the Obsidian binary reader. Do not offer a picker or
  require a helper process for oversized files.
- **Admission.** Test a file at the operation's byte limit and one byte
  above. Include bridge and transport copies, verification and the note
  reserve. Ineligible operations must cause zero reads. Temporary contention
  must wait and recheck the file before reading.
- **Legacy downloads (V07).** Exercise current and retained revisions via
  `requestUrl()`. Check that a missing ciphertext size prevents a GET and
  that short and oversized responses fail before decryption. Test incorrect
  final tags, cancellation and restart from byte zero.
  Never expose unverified bytes or modify the edit base on failure.
- **[Exclusive admission](sync-runtime.md#exclusive-admission) (V07.1–V07.3).**
  When a required file exceeds its idle allowance, drain other grants and
  record the full cost. Check `peakExclusiveOverageBytes` against the excess
  above the total ceiling. Confirm that no second file starts until late
  completions settle.
  Verify normal scheduling resumes after success, cancellation or failure.
- **Lifetime.** Verify one read per snapshot even with many blocks. Track
  the backing buffer through hashing, worker transfer, encryption and
  cancellation. A live verification must observe a fresh snapshot.
- **Races.** Grow, truncate, replace or remove the file while queued and
  during the read. Reject stale bytes and retain newer edits. Simulate an
  interrupted scan and verify it cannot trigger a deletion.
- **Installation (V07.2–V07.3).** Test 8 MiB ± 1 byte and 10 MiB legacy
  and multi-block downloads. Cover creation, a smaller replacement over
  a large base, rescan, edit, upload, move and deletion after restart.
  Verify the live result with a fresh snapshot. Preserve existing files,
  backups and stages when safe verification is unavailable. Test disk
  exhaustion and background termination.
- **Recovery.** Interrupt v2 and v3 transfers and restart with a changed
  source. Reconcile uncertain commits. Check that deferred attachments do
  not prevent unrelated notes from syncing or advance the applied cursor
  past unresolved work.
