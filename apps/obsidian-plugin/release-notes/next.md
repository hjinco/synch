# Next Obsidian plugin release

## Added

## Changed

- On desktop, Synch now reads large attachments through Obsidian. This can use more memory because Obsidian reads the whole file at once.
- Synch now uses the same Unicode rules on every device when checking whether two file or folder names refer to the same path.
- When you close the plugin, Synch cancels queued file transfers immediately and waits for transfers already in progress.
- Synch rejects paths with malformed Unicode so they cannot be mistaken for a different file.
- You can now connect a personal vault that already contains files without an extra confirmation.
- Sync uses less memory when a note has too many lines to merge automatically.
- Synch uses less memory when it first loads the sync engine.

## Fixed

- Synch checks for local file changes while hashing a download’s destination before overwriting it.
- If a queued file grows, Synch checks its memory budget again before reading it.
- Stopping sync during a periodic scan now prevents that scan from starting another transfer.
- Switching vaults clears the previous vault’s active transfers from progress tracking and discards late lookups for file paths, file IDs, the vault ID and pending changes.
- If you switch vaults or change file selection while Synch reads a local edit, Synch skips the outdated result. The next scan picks up changes still on disk.
- If you switch vaults while an upload is waiting for confirmation, Synch ignores the late reply and keeps the edit pending for the next sync.
- The blocked files list now refreshes even if another upload fails. Files that fit a new size limit can resume syncing even if the notification fails.
- Sync can now finish when you move a file into the path of another file whose deletion is still waiting to sync.
- Restarting sync while Synch handles an earlier connection error no longer lets that error pause the new session or schedule a retry.
- When uploads are waiting for memory, Synch saves completed uploads without waiting for the batch timer.
- Switching vaults discards late history results and prevents a restore response from starting a sync in the new vault.
- Synch cancels a queued version restore if you switch vaults, close the plugin, or change file selection without a new scan.
- If recording a failed transfer also fails, Synch keeps the original transfer error so it can retry or report the correct problem.
- If another file takes the name of a conflict copy during sync, Synch keeps that file and tries a new name.
- If Synch cannot confirm which files should stay deferred, it keeps the affected uploads pending.
- Sync no longer stops when multiple skipped remote files share the same path, such as a settings file with sync turned off.
- If you switch vaults or change file selection during a download or recovery, Synch stops before marking the old sync complete. The next sync can resume unfinished writes.
- When you switch vaults, pending file events from the previous vault can no longer queue changes in the new one.
- If you disconnect and reconnect a vault during a file transfer, Synch checks that the transfer still belongs to the current vault before retrying a request, committing an upload or applying a download.
- If two connections try to link the same local vault to different remote vaults at once, Synch keeps the first link.
- Synch now queues sync requests that arrive during reconnection so two updates cannot apply to the same vault at once.
- Synch now detects connections that close during setup and keeps storage limit changes that arrive immediately after connecting.
- A pending connection check no longer hides the server’s reason for ending a sync session.
- Delayed progress updates can no longer replace newer counts or show counts from a disconnected vault.
- Synch now recalculates sync progress if saved counts are invalid, such as when the completed count exceeds the total.
- If Synch cannot save a local edit or deletion, it keeps the previous file record and pending edit together.
- Version history now reports incomplete or mismatched restore and permanent deletion results as errors. If Synch cannot confirm a restore, it checks for files the server already restored.
- Previewing a deleted note stops with an error if the server repeats a page of versions.
- When cursor sharing ends, Synch now unsubscribes from earlier notes even if the last update to the open notes failed.
- Restarting sync after a connection error no longer waits for the previous session’s retry timer.
- When restoring vault settings, Synch saves the file record and the encrypted copy used for future merges together.
- Reapplying vault settings now skips reserved folders inside themes and snippets so other settings can still sync.
- Closing the plugin now cancels pending server connections, even when the server stops responding.
- Sync keeps local changes queued if the server sends an invalid revision, repeats an upload confirmation, or confirms the wrong file.
- Sync gives local and remote conflict copies distinct names when both need to be saved at the same time.
- If Sync cannot apply downloaded changes, it restores pending edits even when it encounters an error reporting the failure.
- Sync stops if the server returns two versions of the same file in one snapshot, preventing writes to the wrong path.
