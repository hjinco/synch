# Next Obsidian plugin release

## Added

- Added a **Change vault password** setting for connected vaults so you can rotate your vault password without changing the vault encryption key.
- Added show/hide password toggles, a live seven-rule password checklist, and plain-language warnings when setting or changing vault passwords.

## Changed

- Replaced the second confirmation dialog during remote vault creation with an inline backup acknowledgment and kept the modal open with your entered inputs if creation fails.
- Updated vault password guidance and recovery notices to explain plainly when password recovery is unavailable without another active administrator.

## Fixed

- Hidden the **Recover password** action when no other active administrator can approve a recovery request.

