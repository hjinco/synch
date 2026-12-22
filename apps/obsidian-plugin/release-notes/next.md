# Next Obsidian plugin release

## Added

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

## Changed

- Kept the mobile status indicator visible with live state icons and colors during `offline`, `reconnecting`, `paused`, `syncing`, `reconciling`, and `pending` states in addition to errors and storage warnings.
- Kept the `Sync now` button available in Settings when Real-time sync is selected.
- Faster initial uploads and downloads on mobile, especially for vaults with many small notes.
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

## Fixed

- Fixed a sync stall when adding text to a note during an interrupted download, including when the new text was much larger than the original note. Sync can now verify shorter edits even when the interrupted version has left version history, provided a newer copy still contains it in full.
- Fixed missed edits when a file was recreated during a rename or deletion, including large files. Reusing the original name now works even if you delete the moved file or edit it on two devices before sync finishes.
- Fixed duplicate file errors when moving a file back and saving it before an upload or rename was confirmed. After a restart, sync protects the destination of a remote move and can resume if the file moves again and its original name is reused.
- Fixed sync stalls when two devices moved the same file and one restored its original name or used that name for a new file. The interrupted move can finish even if the new file synced first.
- Fixed a sync stall when a moved note was edited during a merge. Adding text just before or after the merged content was saved now survives a restart.
- Fixed an issue where moving, deleting, or expanding a file during upload could leave other devices with an outdated copy.
- Fixed a sync stall after an edit, deletion, or reversed rename interrupted an upload. Sync now picks up a save made while a rename was being cancelled and keeps the original file history.
- Fixed a loss of history when moving a file several times during upload, even after more than a day offline. History follows the last saved destination across restarts and large scans. Sync uses delayed rename notifications to distinguish identical copies and keeps a replacement’s history separate if you delete the moved file or reuse its old name. Abandoned uploads release their storage reservations on reconnect.
- Fixed a loss of file history when moving a file to a name whose previous owner was still syncing a move or deletion. If another device edited the deleted file, sync keeps both files.
- Fixed a misleading integrity error when you saved a file again during upload without changing its size.
- Fixed a stall when adding text just before or after sync created a conflict copy. Both the new text and the conflict copy are preserved even if the note was renamed or its previous name was reused.
- Fixed a stall when “Prefer remote” could resolve an interrupted conflict without creating an excluded copy.
- Fixed an issue where an interrupted conflict recovery could restore an older copy of a note after you edited it.
- Improved collaborator presence caret label readability by automatically selecting high-contrast light or dark text for each presence color.
- Reduced editor overhead while typing by skipping redundant collaborator presence updates and decoration rebuilds when remote presence has not changed.
- Made the status bar item and conflict view controls (refresh, file opener, and dismiss) native keyboard-accessible buttons with screen-reader labels and kept conflict row dismiss visible on touch devices.
- Improved automatic three-way Markdown merging to use a linear-space Myers diff so long notes (> 1,413 lines) merge cleanly and quickly without hitting capacity limits.
- Preserve a captured original when replacing a binary file on mobile storage that overwrites occupied copy destinations. Recover it after an interrupted write and keep an edit that appeared at the original path before publication.
- Make blocked-file warning indicators in the file explorer and sync settings keyboard-focusable and announced to screen readers, with notice output on activation.
- Preserve keyboard focus and scroll position across rerenders and screen transitions in folder selection, deleted files, conflicts, version history, and vault connection views.
- Improve screen reader labels and validation error announcements in vault creation, vault connection, sharing approval, server settings, and diagnostics modals.
