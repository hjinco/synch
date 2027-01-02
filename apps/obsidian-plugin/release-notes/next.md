# Next Obsidian plugin release

## Added
- Sync logging is off by default, including after upgrades. Turn on **Record sync activity** before reproducing an issue. It stays on for this vault and device until you turn it off. In **View logs**, search English events, expand details or export the full `.synctrace` file. Logs use aliases and omit file paths and contents. Stopping preserves history. Clearing also deletes logs from earlier versions.
- Add an early 80% storage warning tier before the 95% near-limit warning and over-quota pause.
- Add an `Upgrade to Plus` button in the Subscription settings row.
- Show a localized notice when the server pauses sync for repairs and replace the usual sync controls with `Retry connection`.
- Open a conflict copy to compare it with the original from a banner or the file menu. If the original is missing, review the copy before restoring it.
- Interactive per-hunk conflict merge in the conflict preview modal (`Keep original`, `Keep copy`, `Keep both`), with a merged preview toggle and one-step apply.
- Multi-select checkboxes, `Select all`, and one-confirmation bulk `Keep original` / `Keep copy` resolution in the Sync conflicts view. When keeping copies, select only one per original file. Files changed during confirmation or with unsaved edits are skipped.
- Show sync conflict notices for 10 seconds. Include an **Open conflict view** button only when a conflict copy was saved.
- Click the unresolved conflict count in the desktop status bar to open Sync conflicts.
- On mobile, use **Show sync status** from the command palette to check progress, review unresolved conflicts, or manage sync. On supported phones with Obsidian 1.16 or later and Native interface enabled, **Navigation bar → Show steps** appears below Sync after you connect a vault and disappears when you add the cloud button.
- **Sync conflicts** and **Version history** entries alongside **Deleted files** in Synch settings.
- Glob-based **Ignore patterns** (`*`, `**`, `?`) in File sync settings with inline syntax validation and a live preview of matching vault files.
- **Exclude from Synch** / **Include in Synch** actions in the file explorer context menu for folders and files.
- **Change vault password** setting for connected vaults so you can rotate your vault password without changing the vault encryption key.
- Live seven-rule password requirements checklist and plain-language warning when setting or changing vault passwords.
- Ukrainian and Russian plugin translations and a Language selector at the bottom of Synch settings.

## Changed

- On mobile, show a storage warning when a vault is already full, even before an upload fails.
- On mobile, the sync progress notice appears only at startup. The navigation button switches from a cloud to a loading icon while checking for changes or syncing. The floating sync button no longer covers the navigation bar.
- Connecting to a vault or changing its password now uses only the encrypted vault key assigned to your account.
- Finish syncing all pending edits before downgrading. Earlier plugin versions cannot reliably read changes saved offline by this version.
- Check hidden folders and Obsidian settings every minute without scanning the whole vault when they are unchanged. A full check still runs at least every 15 minutes while polling is active.
- Reuse scheduled vault scans when background checks fall due at the same time.
- Skip unused settings folders and check several file sizes and modification times at once.
- Count time spent reading and checking a note toward the wait for more edits, so slow saves can sync sooner.
- Upload single notes without waiting for other files to join a batch.
- Reduce local database reads when saving a note, including repeated saves with the same content.
- Raise the sync memory budget to at most 1 GiB on mobile and 4 GiB on desktop. The usual budget scales with device RAM. A large file can sync on its own if its memory estimate fits the device ceiling.
- For both v2 and v3 servers, Synch queues new files and edits in memory and writes a local record just before committing each upload. When the queue fills, Synch saves additional edits to the local database right away. After a restart, Synch scans for unsynced files. On v3, if the reply is lost, Synch can still follow later changes from another device without uploading the same file again. If the server no longer has enough history to confirm the upload, Synch keeps a conflict copy.
- On upgrade, Synch discards queued and interrupted uploads from older versions and scans the vault for new and edited files. If the server had already accepted an upload, the file may reappear after a deletion on another device or be saved as a conflict copy.
- Reuse file contents and hashes during uploads when the snapshot fits in memory. If a save, move or deletion goes unreported during an upload, the original version may appear in history before the next scan picks up the change.
- Check the vault listing every 15 minutes during real-time sync, even when hidden folders are excluded. A missed edit can go undetected if both file size and modification time stay the same.
- Speed up creating and moving notes by skipping unrelated pending deletions in v3 vaults.
- Use less local storage for both synced files and pending edits.
- Limit scan cache lookups when saving individual files in large vaults.
- Speed up updates to large attachments by reusing verified local blocks that match the new version at the same position.
- Overlap work on large attachments and adjust how many blocks sync at once as network conditions and available memory change.
- Improve the UI for creating and connecting vaults.
- Check that a custom server is reachable and valid before saving its address.
- Warn before merging files when connecting a personal remote vault to a non-empty local vault.
- Show storage usage, limit, and percentage while sync is paused for insufficient space. Refresh usage automatically after purging deleted files.
- Show the Subscription settings row to organization admins as well as owners, and when signed into official cloud before a vault is connected.
- Check organization vault limits before opening the Create vault password and backup flow, showing a limit dialog with a direct Upgrade link on official cloud when at capacity.
- Localize backend sync and vault policy errors across all 6 supported languages (`en`, `ko`, `ja`, `de`, `zh-tw`, `zh-cn`).
- Keep the conflict list at the same scroll position when selecting files.
- Add a loading state and duplicate-click guard on **Resolve…** while conflict previews load.
- Upgrade the folder picker modal with live search filtering, collapsible folder hierarchy, and in-place toggle updates that preserve scroll position.
- Replace the second confirmation dialog during remote vault creation with an inline backup acknowledgment and keep the modal open with your entered inputs if creation fails. If the vault was created but the connection failed, retrying connects to that same vault. If the server response is lost, check the Connect vault list before trying again.
- Show translated vault errors without marking valid passwords as incorrect when a server request fails.
- Merge independent edits in larger notes without reserving 8 MB of memory for every text merge.

## Fixed

- Retry quietly when a save or move changes a file during sync. If sync still cannot finish after several retries, Synch shows a warning.
- Keep incoming sync moving past old deletions with a trailing space or dot in a path component when the device has no local state for that entry.
- Respect ignore patterns across path capitalization and Unicode differences while keeping unrelated files in selected hidden folders.
- Preserve consecutive file menu exclusions and confirm changes only after saving them.
- Stop repeated upload attempts when the server rejects a replacement upload. Synch keeps your local edits and reports the error.
- Fix an upload conflict that could occur after reconnecting when the server had already received the file but the app hadn't confirmed the save.
- Reject oversized v2 downloads before processing their contents.
- Keep recovery information when a file grows beyond the memory limit during replacement and retry recovery later.
- Stop sending new attachment blocks when the server reports that storage is full.
- Prevent server changes during sign-in and block sign-in while saving a server address.
