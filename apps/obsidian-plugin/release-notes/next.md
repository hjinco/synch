# Next Obsidian plugin release

## Added

- Add an early 80% storage warning tier before the 95% near-limit warning and over-quota pause.
- Add inline Upgrade / Manage subscription, Deleted files, and Resume sync recovery actions to the Storage settings row and interactive actions to the over-quota notice.
- Add an Upgrade to Plus button and plan storage limits in the Subscription settings row.
- Added a distinct server-repair pause status with a `Retry connection` action and localized notice when the server pauses vault sync.
- Added a **Change vault password** setting for connected vaults so you can rotate your vault password without changing the vault encryption key.
- Added a live seven-rule password checklist and plain-language warnings when setting or changing vault passwords.

- Added a native status menu on desktop status bar and mobile status indicator with quick actions to pause or resume sync, run `Sync now`, view and copy logs, open deleted files, open conflicts, and open Synch settings.
- Added keyboard activation (`Tab`, `Enter`, `Space`) for the desktop status bar item.
- Added Command Palette commands to stop/start sync, view and copy sync logs, and open deleted files.
- Added "View version history" to file and editor context menus, Diff/Full text switching plus Copy and Restore actions in the version preview modal, and formatted file sizes on version history entries.
- Manage vault collaborators directly inside Obsidian's Vault sharing modal, including inviting teammates by email (with copyable fallback links), viewing seat usage and members, removing members, and resending or canceling pending invitations.
- Encrypted Setup URI (`obsidian://synch-setup`) and locally generated QR code onboarding to export and import server URL and vault encryption key using a short transfer passphrase.
- Read-only active server summary row in Synch settings after sign-in showing the server URL, self-hosted server version, and an **Export device setup** action when a remote vault is connected.
- Add show/hide password toggles to vault creation and connection dialogs.
- Add a Create vault button to the empty remote vault picker.
- Added glob-based **Ignore patterns** (`*`, `**`, `?`) in File sync settings with inline syntax validation and a live preview of matching vault files.
- Added **Exclude from Synch** / **Include in Synch** actions to the file explorer context menu for folders and files.
- Added offline recovery controls (`Retry connection`, current server visibility, and local `Sign out`) and always-visible diagnostics in Synch settings so offline and self-hosted users can recover without restarting Obsidian.
- Added search, severity and file filters (`All`, `Errors`, `Warnings`, `Files`), pause/resume with buffered-event notice, and plain-text log export to the Sync diagnostics modal.
- Interactive per-hunk conflict merge in the conflict preview modal (`Keep original`, `Keep copy`, `Keep both`), with a merged preview toggle and one-step apply.
- Multi-select checkboxes, `Select all`, and one-confirmation bulk `Keep original` / `Keep copy` resolution in the Sync conflicts view.
- Unresolved conflict count badge in the status bar and mobile status indicator, actionable 10-second sync conflict notices with an **Open conflict view** button, and **Sync conflicts** and **Version history** entries alongside **Deleted files** in Synch settings.

## Changed

- Keep exact storage usage (bytes, limit, and percentage) visible when storage quota is exceeded.
- Show the Subscription settings row to organization admins as well as owners.
- Refresh storage usage after purging items in Deleted files so Resume sync activates once usage drops below the limit.
- Localized backend sync and vault policy errors across all 6 supported languages (`en`, `ko`, `ja`, `de`, `zh-tw`, `zh-cn`).
- Replaced the second confirmation dialog during remote vault creation with an inline backup acknowledgment and kept the modal open with your entered inputs if creation fails.
- Updated vault password guidance and recovery notices to explain plainly when password recovery is unavailable.

- Kept the mobile status indicator visible with live state icons and colors during `offline`, `reconnecting`, `paused`, `syncing`, `reconciling`, and `pending` states in addition to errors and storage warnings.
- Kept the `Sync now` button available in Settings when Real-time sync is selected.
- Moved vault disconnect out of the connected Sync row into a dedicated Account group alongside Authentication and Sign out, and added confirmation modals with destructive button styling for disconnecting a vault or signing out.
- Always show the Vault sharing button in Vault management settings across Free, Starter, Plus, and self-hosted plans, with inline Sync Plus upgrade and paused-sharing restore actions.
- Pause sync right after creating or connecting a remote vault so you can review file sync rules, excluded folders, sync frequency, and conflict handling before clicking Start sync.
- Warn and require confirmation before connecting a personal remote vault to a non-empty local vault.
- Skip automatic Version History refreshes while the Version History pane is hidden, and load the active file’s history when the pane is revealed.
- Saving a custom server URL or importing a Setup URI now verifies `/health` (`synch-api`) before saving, blocking unreachable or invalid servers with a clear error message.
- Prefill the local Obsidian vault name when creating a remote vault and clarify that forgotten vault passwords cannot be recovered.
- Show the Subscription row in Synch settings for signed-in official cloud users even when no remote vault is connected.
- Check organization vault limits before opening the Create vault password and backup flow, showing a limit dialog with a direct Upgrade link when at capacity.
- Prune excluded Obsidian config folders during vault scans and run config and hidden-folder listings with bounded parallel I/O to speed up sync reconciliation.
- Upgraded the folder picker modal with live search filtering, collapsible folder hierarchy, and in-place toggle updates that preserve scroll position.
- Announce loading states, errors, clipboard outcomes, diagnostics summaries, and sync or storage status transitions to screen readers without moving keyboard focus.
- Pipeline large v3 manifest block uploads and downloads with a bounded concurrency window on desktop to reduce high-RTT transfer latency while keeping mobile sequential and preserving memory ceilings.
- Added a loading state and duplicate-click guard on **Resolve…** while conflict previews load.

## Fixed

- Real-time sync now retries files that changed while Synch was reading them, even if you don’t edit them again.
- Fixed a sync interruption when a file's modification time changed during verification but its contents stayed the same.
- Fixed a sync stall when connecting a vault that already contains files at the same paths as the remote vault. Identical files now keep their remote history. Different versions follow your conflict settings.
- Fixed a sync failure when you excluded a folder containing a new note before its first upload. Other notes now sync while the draft stays local.
- Fixed a loss of note history when you deleted a note, moved another note to its path, and edited it before sync finished starting. The moved note now keeps its own history after a reload.
- Improved collaborator presence caret label readability by automatically selecting high-contrast light or dark text for each presence color.
- Reduced editor overhead while typing by skipping redundant collaborator presence updates and decoration rebuilds when remote presence has not changed.
- Made the status bar item and conflict view controls (refresh, file opener, and dismiss) native keyboard-accessible buttons with screen-reader labels and kept conflict row dismiss visible on touch devices.
- Improved automatic three-way Markdown merging to use a linear-space Myers diff so long notes (> 1,413 lines) merge cleanly and quickly without hitting capacity limits.
- Preserve a captured original when replacing a binary file on mobile storage that overwrites occupied copy destinations. Recover it after an interrupted write and keep an edit that appeared at the original path before publication.
- Make blocked-file warning indicators in the file explorer and sync settings keyboard-focusable and announced to screen readers, with notice output on activation.
- Preserve keyboard focus and scroll position across rerenders and screen transitions in folder selection, deleted files, conflicts, version history, and vault connection views.
- Improve screen reader labels and validation error announcements in vault creation, vault connection, sharing approval, server settings, and diagnostics modals.
- Show loading state and prevent duplicate requests when previewing versions in version history.
- Keep loaded rows and scroll position intact when paginating, toggling items, or previewing in Deleted files and folder selection modals.
- Show clipboard confirmation or manual copy fallback notice when copying a vault verification code.
- Keyboard accessibility (`Enter` and `Space`) for the refresh, file link, and dismiss controls in the Sync conflicts view.
- A note now keeps its history if you rename it back and edit it before sync confirms the first rename. A note you create or move into its place keeps its own history.
- Fixed a case where undoing a rename while another device edited the note required a second sync.
