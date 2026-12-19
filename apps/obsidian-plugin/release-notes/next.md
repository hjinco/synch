# Next Obsidian plugin release

## Added

- On v3 vaults, Synch can download files larger than 8 MiB, including files originally uploaded with v2. Large downloads can temporarily pause other transfers to reduce memory use.
- On v3 vaults, Synch syncs renames and deletions without reuploading unchanged files. Obsidian can apply remote renames and deletions to files up to 8 MiB after verifying the local contents.

## Changed

- On v3 vaults, Synch can resume interrupted attachment uploads without resending blocks the server already received.
- On v3 vaults, Synch can now reuse unchanged blocks when a large attachment is replaced with a smaller file, even if the previous version had more than 4,096 blocks.
- On v3 vaults, Synch can upload files larger than 8 MiB when they fit the device’s memory budget. Synch reuses unchanged blocks and keeps syncing notes when an attachment is too large to upload.

## Fixed

- On v3 vaults, Synch preserves edits made during a download, rename or deletion. It keeps the original in the vault trash during remote renames and deletions and leaves incomplete copies pending.

- On v3 vaults, Synch discards an unfinished download if its read lease expires during verification and starts fresh on the next sync.
- On v2 vaults, Synch now rechecks file size and modification time before and after reading a file for upload. If either changes, Synch skips that upload and continues syncing other files.
- Synch retries a scan if a listed settings file or hidden file disappears during the scan, preventing accidental deletions.
- On v3 vaults, Synch can save pending edits to previously synced files while offline without requesting a new sign-in token.
- On v3 vaults, Synch can now apply remote Markdown updates when the local note still matches the last synced version. If the storage adapter lacks a required operation, Synch leaves that file pending and continues syncing other files.
- Fixed duplicate error notifications when Synch failed to connect to the server.
- Queued uploads no longer try to refresh sign-in credentials after the sync connection closes.
- If the server disconnects while Synch checks for changes after restoring a file version, Synch now shows the reason the server provided.
