# Next Obsidian plugin release

## Added
- Add an early 80% storage warning tier before the 95% near-limit warning and over-quota pause.
- Add inline Upgrade, Deleted files, and Resume sync recovery actions to the Storage settings row and interactive actions to the over-quota notice.
- Add an Upgrade to Plus button and plan storage limits in the Subscription settings row.

- Added inline `View deleted files` and `Upgrade` / `Manage subscription` recovery actions to the Storage row in Settings when storage is near or over limit.
- Added a distinct server-repair pause status with a `Retry connection` action and localized notice when the server pauses vault sync.

## Changed
- Keep exact storage usage (bytes, limit, and percentage) visible when storage quota is exceeded.
- Show the Subscription settings row to organization admins as well as owners.
- Refresh storage usage after purging items in Deleted files so Resume sync activates once usage drops below the limit.

- Improve the UI for creating and connecting vaults.
- Check that a custom server is reachable and valid before saving its address.
- Warn before merging files when connecting a personal remote vault to a non-empty local vault.

- Preserved exact storage usage numbers (`used / limit` and percentage) alongside the warning when storage quota is exceeded.
- Localized backend sync and vault policy errors across all 6 supported languages (`en`, `ko`, `ja`, `de`, `zh-tw`, `zh-cn`).

- Show the Subscription row in Synch settings for signed-in official cloud users even when no remote vault is connected.
- Check organization vault limits before opening the Create vault password and backup flow, showing a limit dialog with a direct Upgrade link when at capacity.

## Fixed

- Prevent server changes during sign-in and block sign-in while saving a server address.
