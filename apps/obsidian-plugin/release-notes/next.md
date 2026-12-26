# Next Obsidian plugin release

## Added
- Add an early 80% storage warning tier before the 95% near-limit warning and over-quota pause.
- Add inline recovery actions (`Upgrade` / `Manage subscription`, `Deleted files`, and `Resume sync`) to the Storage settings row and interactive actions to the over-quota notice.
- Add an `Upgrade to Plus` button in the Subscription settings row.
- Add a distinct server-repair pause status with a `Retry connection` action and localized notice when the server pauses vault sync.

## Changed
- Improve the UI for creating and connecting vaults.
- Check that a custom server is reachable and valid before saving its address.
- Warn before merging files when connecting a personal remote vault to a non-empty local vault.
- Keep exact storage usage (bytes, limit, and percentage) visible when storage quota is exceeded, and let users refresh usage while sync is paused. After purging deleted files, check live usage before enabling `Resume sync`.
- Show the Subscription settings row to organization admins as well as owners, and when signed into official cloud before a vault is connected.
- Check organization vault limits before opening the Create vault password and backup flow, showing a limit dialog with a direct Upgrade link on official cloud when at capacity.
- Localize backend sync and vault policy errors across all 6 supported languages (`en`, `ko`, `ja`, `de`, `zh-tw`, `zh-cn`).

## Fixed

- Prevent server changes during sign-in and block sign-in while saving a server address.
