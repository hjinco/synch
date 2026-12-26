# Next Obsidian plugin release

## Added
- Add an early 80% storage warning tier before the 95% near-limit warning and over-quota pause.
- Add an `Upgrade to Plus` button in the Subscription settings row.
- Show a localized notice when the server pauses sync for repairs and replace the usual sync controls with `Retry connection`.

## Changed

- Check hidden folders and Obsidian settings every minute without scanning the whole vault when they are unchanged. A full check still runs at least every 15 minutes while polling is active.
- Reuse scheduled vault scans when background checks fall due at the same time.
- Skip unused settings folders and check several file sizes and modification times at once.
- Count time spent reading and checking a note toward the wait for more edits, so slow saves can sync sooner.
- Upload single notes without waiting for other files to join a batch.
- Speed up updates to large attachments by reusing verified local blocks that match the new version at the same position.
- Overlap work on large attachments and adjust how many blocks sync at once as network conditions and available memory change.
- Improve the UI for creating and connecting vaults.
- Check that a custom server is reachable and valid before saving its address.
- Warn before merging files when connecting a personal remote vault to a non-empty local vault.
- Show storage usage, limit, and percentage while sync is paused for insufficient space. Refresh usage automatically after purging deleted files.
- Show the Subscription settings row to organization admins as well as owners, and when signed into official cloud before a vault is connected.
- Check organization vault limits before opening the Create vault password and backup flow, showing a limit dialog with a direct Upgrade link on official cloud when at capacity.
- Localize backend sync and vault policy errors across all 6 supported languages (`en`, `ko`, `ja`, `de`, `zh-tw`, `zh-cn`).

## Fixed

- Stop sending new attachment blocks when the server reports that storage is full.
- Prevent server changes during sign-in and block sign-in while saving a server address.
