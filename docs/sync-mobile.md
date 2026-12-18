# Obsidian desktop and mobile file checks

**Validation plan · 2026-12-18** · [Runtime admission](sync-runtime.md#obsidian-snapshots)
and [plugin-only mobile support](sync-v3.md#11-plugin-only-mobile-support).

The same plugin reads local binary content through Obsidian's
`Vault.readBinary(file)` or `DataAdapter.readBinary(path)` on desktop and
mobile. This applies to v2 and v3. The earlier file picker proposal is
retired. Keep the original vault entry and edit base pending when the
source cannot be read safely.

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
  reserve. With bounded admission, a permanent overrun must cause zero
  reads. Temporary contention must wait and recheck the file before reading.
- **Lifetime.** Verify one read per snapshot even with many blocks. Track
  the backing buffer through hashing, worker transfer, encryption and
  cancellation. A live verification must observe a fresh snapshot.
- **Races.** Grow, truncate, replace or remove the file while queued and
  during the read. Reject stale bytes and retain newer edits. Simulate an
  interrupted scan and verify it cannot trigger a deletion.
- **Installation.** Test a large new download separately from replacing,
  moving or deleting an existing file. If an existing file, backup or
  stage cannot be verified within budget, preserve it and defer the
  dependent operation. Test disk exhaustion and background termination.
- **Recovery.** Interrupt v2 and v3 transfers and restart with a changed
  source. Reconcile uncertain commits. Check that deferred attachments do
  not prevent unrelated notes from syncing or advance the applied cursor
  past unresolved work.
