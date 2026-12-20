# Next Obsidian plugin release

## Added

These features are available on Synch Cloud and on self-hosted servers running **2026.12.15 or later**. If you host your own server, check its version in Synch settings and follow the [server update guide](https://github.com/hjinco/synch/blob/main/docs/server-upgrade.md) if needed.

- Synch can sync selected Obsidian settings, themes and plugins. Re-enabling a category restores skipped updates even when no other files have changed.
- Download-only sync now works for files uploaded before and after a server update. If an untracked local file is in the way, Synch keeps it and reports the download as incomplete.
- Synch can download files larger than 8 MiB, including files uploaded before the server update.
- Synch checks the original attachment before replacing it with an updated copy from another device.
- Synch verifies local files before applying remote renames and deletions, including for files larger than 8 MiB. Renaming a file no longer uploads unchanged contents.
- If you rename a file on one device and edit it on another, Synch keeps the edits under the new name. If another file already uses that name, Synch waits until the name is free.
- You can preview and restore earlier versions of a file, including versions saved before the server update. Synch asks for confirmation if restoring a version will delete the file. You can also preview deleted notes.
- You can restore up to 100 deleted files at once, including files saved before the server update. If a file cannot be restored, the dialog shows its name and the reason. Other selected files can still be restored.
- Synch can merge edits to different lines of a Markdown note when the original version is still available.
- Synch now uses your device’s conflict setting when it cannot merge edits. By default, it syncs a copy of your edits and shows it in the conflicts pane. With “Prefer remote”, it keeps your edits in the vault trash and applies the remote change.

## Changed

- When you reopen a connected vault with sync enabled, Synch verifies your session and requests a sync token in one step while Obsidian loads the workspace. It loads vault management details when you open Synch settings.
- Synch checks for changes faster when you reopen a large vault. It checks pending uploads in batches and can reuse local records for unchanged files even when other files are still syncing. This also reduces memory use during the scan.
- Removed the descriptions under Sync diagnostics and Plugin diagnostics in settings.
- After a restart, Synch uses the last confirmed server version to scan files and queue offline edits before reconnecting.
- If Synch settings show a server update notice, sync still works. Follow the guide in settings to update your self-hosted server by **January 15, 2027**. Plugin releases after that date pause sync until you update the server. Local edits are preserved.
- If the server requires a newer plugin, Synch pauses sync and directs you to Community plugins in Obsidian. Local edits stay on your device.
- Once Synch connects to a server running 2026.12.15 or later, it pauses sync if that server falls below the minimum version, even after a restart.
- Synch prepares new files in parallel during the initial scan and gives Obsidian more time to respond when scanning large vaults.
- The conflicts pane checks large vaults for conflict copies faster.
- Synch redraws the sync indicator less often when many files are syncing.
- With several notes open, Synch makes fewer database reads to show other users’ cursors during sync.
- Synch checks file types, excluded folders and other sync settings faster during large vault scans.
- Synch loads its sync engine faster on devices with built-in Base64 decoding for byte arrays.
- Synch can scan, upload and update files that exceed the usual sync memory budget. Large files may use extra memory and temporarily pause other transfers.

### Synch Cloud and self-hosted servers running 2026.12.15 or later

- Synch can upload and download independent notes in parallel to speed up the first sync on a device.
- The diagnostic log now distinguishes unsupported file writes from a lack of memory for a download.
- After a server update, Synch resumes unsent edits, renames and deletions. It also retries files blocked by the old file size limit.
- If Obsidian closes while preparing an upload, Synch checks for your latest save when it restarts. It resumes interrupted transfers without resending blocks the server confirmed it received.
- Synch can now reuse unchanged blocks when a large attachment is replaced with a smaller file, even if the previous version had more than 4,096 blocks.

## Fixed

- Synch keeps the vault connected if a proxy returns a generic 403 or 404 error when requesting a sync token.
- If a server issue pauses sync, disconnecting the vault now lets you create or connect a vault again in settings.
- Stopping sync now takes effect immediately, even if Obsidian cannot save the setting. You can retry saving the pause without restarting sync. Other settings can also be saved again after a failed write.
- Synch discards delayed updates to your cursor when the active note’s sync ID changes.
- On older self-hosted servers, Synch now rechecks file size and modification time before and after reading a file for upload. If either changes or you save the file again during upload, Synch skips the outdated copy and continues syncing other files.
- Synch retries a scan if a listed settings file or hidden file disappears during the scan, preventing accidental deletions.
- Fixed duplicate error notifications when Synch failed to connect to the server.
- Queued uploads no longer try to refresh sign-in credentials after the sync connection closes.
- If the server disconnects while Synch checks for changes after restoring a file version, Synch now shows the reason the server provided.

### Synch Cloud and self-hosted servers running 2026.12.15 or later

- Synch can finish interrupted downloads, renames and conflict copies even when the file has changed again on another device. If the local file contains a partial copy or a later edit, Synch leaves it untouched.
- After you upgrade from 0.7.0, Synch can recover offline edits even if another device changed the same note. It checks whether the server already received your changes. If it cannot confirm what happened, it keeps your edits on the device and continues syncing other files.
- Synch now checks for your latest save when another device updates the same file during an upload. It also checks whether an interrupted upload succeeded before sending the file again.
- Synch picks up changes made while a folder or file type was excluded as soon as you include it again, even after a restart.
- Synch preserves local edits and pending uploads when a file needs an unavailable key. Other files can still sync, and you can still browse deleted files that your device can decrypt.
- Synch continues downloading other files while waiting for a file to move. It retries the pending file on the next sync.
- Synch now applies deletions made by earlier versions of the plugin or CLI. It checks that the local file still matches the synced copy before moving it to the vault trash.
- Synch picks up edits saved just before a remote replacement, rename or deletion, even when Obsidian reports the save late. It keeps the original in the vault trash during remote renames and deletions and leaves incomplete copies pending.
- Synch discards an unfinished download if its read lease expires during verification and starts fresh on the next sync.
- Synch can save pending edits to previously synced files while offline without requesting a new sign-in token.
- Synch can now apply remote Markdown updates when the local note still matches the last synced version. If the storage adapter lacks a required operation, Synch leaves that file pending and continues syncing other files.
