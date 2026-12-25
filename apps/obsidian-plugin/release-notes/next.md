# Next Obsidian plugin release

## Added

- Show or hide passwords using the eye icon inside each password field when creating or connecting a vault.
- Add a Create vault button to the empty remote vault picker.

## Changed

- Place both password fields below their labels in Create vault so they use the full width of the dialog.
- Prefill the local Obsidian vault name when creating a remote vault and clarify that forgotten vault passwords cannot be recovered.
- Check `/health` before saving a custom server URL and show an error if the server is unreachable or invalid.
- Show a merge warning before connecting a personal remote vault to a non-empty local vault.

## Fixed

- Disable device sign-in while checking and saving the server address so sign-in stays on the server where it started.
