# Next Obsidian plugin release

## Added

- Added "View version history" to file and editor context menus, Diff/Full text switching plus Copy and Restore actions in the version preview modal, and encrypted sizes for whole-file versions in the history list and preview.
- Added a native status menu on desktop status bar and mobile status indicator with quick actions to pause or resume sync, run `Sync now`, view and copy logs, open deleted files, open conflicts, and open Synch settings.
- Added Command Palette commands to stop/start sync, open sync diagnostics (available before sign-in or vault connection), and open deleted files.
- Added offline recovery controls (`Retry connection`, server details for self-hosted users only, and local `Sign out`) and always-visible diagnostics in Synch settings so offline and self-hosted users can recover without restarting Obsidian.
- Added search, severity and file filters (`All`, `Errors`, `Warnings`, `Files`), pause/resume with buffered-event notice, and plain-text log export to the Sync diagnostics modal.
- Manage vault collaborators directly inside Obsidian's Vault sharing modal, including inviting teammates by email (with copyable fallback links), viewing seat usage and members, removing members, and resending or canceling pending invitations.
- Add show/hide password toggles to vault creation and connection dialogs.
- Add a Create vault button to the empty remote vault picker.
- Encrypted Setup URI (`obsidian://synch-setup`) and locally generated QR code onboarding to export and import server URL and vault encryption key using a short transfer passphrase.

## Changed

- Limit Vault sharing and access requests to the connected vault.
- Always show the Vault sharing button in Vault management settings across Free, Starter, Plus, and self-hosted plans, with inline Sync Plus upgrade and paused-sharing restore actions.
- Prefill the local Obsidian vault name when creating a remote vault and clarify that forgotten vault passwords cannot be recovered.
- Saving a custom server URL or importing a Setup URI now verifies `/health` (`synch-api`) before saving, blocking unreachable or invalid servers with a clear error message.
- Pause sync right after creating or connecting a remote vault so you can review file sync rules, excluded folders, sync frequency, and conflict handling before clicking Start sync.
- Warn and require confirmation before connecting a personal remote vault to a non-empty local vault.
- Show the self-hosted server URL and version in one row after sign-in.
- Show just the remote vault name in Account settings, including after restarting Obsidian.
- Skip automatic Version History refreshes while the Version History pane is hidden, and load the active file’s history when the pane is revealed.
- Announce loading states, errors, clipboard outcomes, diagnostics summaries, and sync or storage status transitions to screen readers without moving keyboard focus.
- Kept the mobile status indicator visible with live state icons and colors during `offline`, `reconnecting`, `paused`, `syncing`, `reconciling`, and `pending` states in addition to errors and storage warnings.
- Kept the `Sync now` button available in Settings when Real-time sync is selected.
- Moved vault disconnect out of the connected Sync row into a dedicated Account group alongside Authentication and Sign out, and added brief confirmation dialogs with destructive buttons for disconnecting a vault or signing out.
- Sync diagnostics settings are now always available in Synch settings, including when offline, signed out, or disconnected from a remote vault.

## Fixed

- Fixed a case where moving a file back to its original name could detach its version history if a scan finished before the rename notification.
- Fixed an `Unresolved v3 revision` error when you kept typing during an upload. Synch now syncs the latest save automatically.
- Fixed a sync stall when two files swapped names on one device and the same file was edited on both devices.
- Fixed an early sync completion report when you saved another edit during manual sync.
- Improved collaborator presence caret label readability by automatically selecting high-contrast light or dark text for each presence color.
- Reduced editor overhead while typing by skipping redundant collaborator presence updates and decoration rebuilds while keeping stationary collaborators visible after the editor resets.
- Make blocked-file warning indicators in the file explorer and sync settings keyboard-focusable and announced to screen readers, with notice output on activation.
- Made the status bar item and conflict view controls (refresh, file opener, and dismiss) native keyboard-accessible buttons with screen-reader labels and kept conflict row dismiss visible on touch devices.
- Improve screen reader labels and validation error announcements in vault creation, vault connection, sharing approval, server settings, and diagnostics modals. Verification code copy failures also appear in the connection dialog.
- Preserve keyboard focus and scroll position across rerenders and screen transitions in folder selection, deleted files, conflicts, version history, and vault connection views.
- Show loading state and prevent duplicate requests when previewing versions in version history.
- Keep loaded rows and scroll position intact when paginating, toggling items, or previewing in Deleted files and folder selection modals.
- Show clipboard confirmation or manual copy fallback notice when copying a vault verification code.
