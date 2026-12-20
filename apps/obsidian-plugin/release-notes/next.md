# Next Obsidian plugin release

## Added

- On v3 vaults, Synch can sync selected Obsidian settings, themes and plugins. Re-enabling a category restores skipped updates even when no other files have changed.
- Download-only sync on v3 vaults now supports both new files and files uploaded with v2. If an untracked local file is in the way, Synch keeps it and reports the download as incomplete.
- On v3 vaults, Synch can download files larger than 8 MiB, including files originally uploaded with v2.
- On v3 vaults, Synch verifies local files before applying remote renames and deletions, including for files larger than 8 MiB. Renaming a file no longer uploads unchanged contents.
- On v3 vaults, if you rename a file on one device and edit it on another, Synch keeps the edits under the new name. If another file already uses that name, Synch waits until the name is free.
- On v3 vaults, you can preview and restore earlier versions of a file, including versions saved with v2. Synch asks for confirmation if restoring a version will delete the file. You can also preview deleted notes.
- On v3 vaults, you can restore up to 100 deleted files at once, including files saved with v2. If a file cannot be restored, the dialog shows its name and the reason. Other selected files can still be restored.
- On v3 vaults, Synch can merge edits to different lines of a Markdown note when the original version is still available.
- On v3 vaults, Synch now uses your device’s conflict setting when it cannot merge edits. By default, it syncs a copy of your edits and shows it in the conflicts pane. With “Prefer remote”, it keeps your edits in the vault trash and applies the remote change.

## Changed

- After a restart, Synch uses the last confirmed server version to scan files and queue offline edits before reconnecting.
- After your server upgrades to v3, Synch remembers the upgrade across restarts and pauses sync if the server reports an older version.
- Synch prepares new files in parallel during the initial scan and gives Obsidian more time to respond when scanning large vaults.
- The conflicts pane checks large vaults for conflict copies faster.
- Synch redraws the sync indicator less often when many files are syncing.
- With several notes open, Synch makes fewer database reads to show other users’ cursors during sync.
- Synch spends less time checking sync settings when scanning large vaults, especially when many folders are excluded.
- On v3 vaults, the diagnostic log now distinguishes unsupported file writes from a lack of memory for a download.
- Synch loads its sync engine faster on devices with built-in Base64 decoding for byte arrays.
- After a vault upgrades to v3, Synch resumes unsent edits, renames and deletions. It also retries files blocked by the old file size limit.
- On v3 vaults, if Obsidian closes while preparing an upload, Synch checks for your latest save when it restarts. It resumes interrupted transfers without resending blocks the server confirmed it received.
- On v3 vaults, Synch can now reuse unchanged blocks when a large attachment is replaced with a smaller file, even if the previous version had more than 4,096 blocks.
- On v2 and v3 vaults, Synch can scan, upload and update files that exceed the usual sync memory budget. Large files may use extra memory and temporarily pause other transfers.

## Fixed

- Stopping sync now takes effect immediately, even if Obsidian cannot save the setting. You can retry saving the pause without restarting sync. Other settings can also be saved again after a failed write.
- Synch discards delayed updates to your cursor when the active note’s sync ID changes.
- On v3 vaults, Synch can finish interrupted downloads, renames and conflict copies even when the file has changed again on another device. If the local file contains a partial copy or a later edit, Synch leaves it untouched.
- When a vault upgrades to v3, Synch checks whether the server received your last v2 change. It keeps newer edits and continues syncing other files if it cannot confirm the result.
- On v3 vaults, Synch now checks for your latest save when another device updates the same file during an upload. It also checks whether an interrupted upload succeeded before sending the file again.
- On v3 vaults, when you include a folder or file type again, Synch picks up changes made while it was excluded, even after a restart.
- On v3 vaults, Synch preserves local edits and pending uploads when a file needs an unavailable key. Other files can still sync, and you can still browse deleted files that your device can decrypt.
- On v3 vaults, Synch continues downloading other files while waiting for a file to move. It retries the pending file on the next sync.
- On v3 vaults, Synch now applies deletions made by v2 clients. It checks that the local file still matches the synced copy before moving it to the vault trash.
- On v3 vaults, Synch picks up edits saved just before a remote replacement, rename or deletion, even when Obsidian reports the save late. It keeps the original in the vault trash during remote renames and deletions and leaves incomplete copies pending.
- On v3 vaults, Synch discards an unfinished download if its read lease expires during verification and starts fresh on the next sync.
- On v2 vaults, Synch now rechecks file size and modification time before and after reading a file for upload. If either changes, Synch skips that upload and continues syncing other files.
- Synch retries a scan if a listed settings file or hidden file disappears during the scan, preventing accidental deletions.
- On v3 vaults, Synch can save pending edits to previously synced files while offline without requesting a new sign-in token.
- On v3 vaults, Synch can now apply remote Markdown updates when the local note still matches the last synced version. If the storage adapter lacks a required operation, Synch leaves that file pending and continues syncing other files.
- Fixed duplicate error notifications when Synch failed to connect to the server.
- Queued uploads no longer try to refresh sign-in credentials after the sync connection closes.
- If the server disconnects while Synch checks for changes after restoring a file version, Synch now shows the reason the server provided.
