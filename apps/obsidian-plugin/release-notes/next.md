# Next Obsidian plugin release

## Added
- Add an early 80% storage warning tier before the 95% near-limit warning and over-quota pause.
- Add inline Upgrade, Deleted files, and Resume sync recovery actions to the Storage settings row and interactive actions to the over-quota notice.
- Add an Upgrade to Plus button and plan storage limits in the Subscription settings row.

## Changed
- Keep exact storage usage (bytes, limit, and percentage) visible when storage quota is exceeded.
- Show the Subscription settings row to organization admins as well as owners.
- Refresh storage usage after purging items in Deleted files so Resume sync activates once usage drops below the limit.

- Improve the UI for creating and connecting vaults.
- Check that a custom server is reachable and valid before saving its address.
- Warn before merging files when connecting a personal remote vault to a non-empty local vault.

## Fixed

- Prevent server changes during sign-in and block sign-in while saving a server address.
