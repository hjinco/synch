# Obsidian desktop and mobile file checks

**V09 · 2026-12-19** · [Runtime admission](sync-runtime.md#obsidian-snapshots)
and [plugin-only mobile support](sync-v3.md#plugin-only-mobile-support).

Run on real devices once v3 is feature complete and before changing
production defaults. Use `Vault.readBinary(file)` or
`DataAdapter.readBinary(path)` for local binary files on both platforms.
Measure host allocations and UI responsiveness separately from charged
bytes, including when a file grows between stat and read.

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
- **Legacy downloads.** Exercise current and retained revisions via
  `requestUrl()`. Check that a missing ciphertext size prevents a GET and
  that short and oversized responses fail before decryption. Test incorrect
  final tags, cancellation and restart from byte zero.
  Never expose unverified bytes or modify the edit base on failure.
- **[Exclusive admission](sync-runtime.md#exclusive-admission).**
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
- **Installation.** Test 8 MiB ± 1 byte and 10 MiB legacy
  and multi-block downloads. Cover creation, a smaller replacement over
  a large base, rescan, edit, upload, move and deletion after restart.
  Verify the live result with a fresh snapshot. Preserve existing files,
  backups and stages when safe verification is unavailable. Test disk
  exhaustion and background termination.
- **Recovery.** Interrupt v2 and v3 transfers and restart with a changed
  source. Reconcile uncertain commits. Check that deferred attachments do
  not prevent unrelated notes from syncing or advance the applied cursor
  past unresolved work.
