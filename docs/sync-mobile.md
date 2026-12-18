# Mobile file selection for large uploads

**Proposal · 2026-12-18** · Follow-up to [plugin-only mobile support](sync-v3.md#11-plugin-only-mobile-support).

The first v3 plugin keeps an edit pending when it cannot obtain safe,
repeatable reads from Obsidian. A later release could let the user select
the source through a file picker on supported devices. This is an upload
option. Evaluate it as an additional [source capability](sync-runtime.md#host-capabilities).
Download, replacement and deletion keep their existing checks.

## Reading the selected file

1. Bind the selection to the pending vault entry and its original edit
   base. Verify the selected source corresponds to the intended edit.
   A matching filename or size alone is insufficient. If the plugin cannot
   establish that match, preserve the edit and leave the operation pending.
2. Use [File.slice](https://developer.mozilla.org/en-US/docs/Web/API/Blob/slice)
   to supply the [bounded upload reader](sync-runtime.md#upload) for the
   normal [upload plan](sync-v3.md#upload-by-root-kind). Recheck the source
   and the vault entry before commit.
3. On interruption, revalidate any reselected file against the journal
   before resuming. Preserve newer edits and reconcile uncertain commits
   before replacing a plan. Cancellation leaves local files untouched.

## Validation before enabling

- Verify source identity, repeatable reads and peak memory on each supported
  OS, Obsidian version and WebView. Include files larger than the memory budget.
- Exercise cancellation, permission loss, background termination, reselection
  of a different file with the same name and size, and edits during upload.
- Confirm unrelated notes keep syncing when selection fails. Never interpret
  a missing selection as a deletion or silently read an unbounded buffer.
