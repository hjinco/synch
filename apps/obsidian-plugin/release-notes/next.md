# Next Obsidian plugin release

## Added

- Show or hide passwords using the eye icon inside each password field when creating or connecting a vault.
- Add a Create vault button to the empty remote vault picker.

## Changed

- Use Obsidian’s built-in title bar and footer buttons for plugin dialogs. Align the connection form with the dialog edges and move “All vaults” to the footer with a back arrow.
- Give Create vault more space below the title and full-width password fields.
- Prefill the local Obsidian vault name and show the password recovery warning only beside the password field.
- Check `/health` before saving a custom server URL and show an error if the server is unreachable or invalid.
- Show a merge warning before connecting a personal remote vault to a non-empty local vault.

## Fixed

- Disable device sign-in while checking and saving the server address so sign-in stays on the server where it started.
