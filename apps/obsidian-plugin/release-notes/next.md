# Next Obsidian plugin release

## Added

- Add show/hide password toggles to vault creation and connection dialogs.
- Add a Create vault button to the empty remote vault picker.

## Changed

- Prefill the local Obsidian vault name when creating a remote vault and clarify that forgotten vault passwords cannot be recovered.
- Check `/health` before saving a custom server URL and show an error if the server is unreachable or invalid.
- Warn and require confirmation before connecting a personal remote vault to a non-empty local vault.

## Fixed

- Disable device sign-in while checking and saving the server address so sign-in stays on the server where it started.
