# Next Obsidian plugin release

## Added

## Changed

- Idle connections can now stay open without waking the Cloudflare server for each connection check. Update both the plugin and server to use this optimization.
- Sync diagnostics show whether a scan or an Obsidian event queued a deletion.

## Fixed

- Synchrun checks storage before treating a file missing from Obsidian’s file list as deleted.
- Renaming a file by changing only its capitalization preserves its sync history, even if you also edit the file.
- If you restore a file before its deletion uploads, Synchrun checks the file again and syncs the restored copy.
- Folder exclusions now apply to uploads and downloads when different capitalization refers to the same folder. Sync resumes pending changes when you include the folder again.
- Turning off sync for a vault setting cancels any pending deletion. When you turn sync back on, Synchrun restores the missing setting and retries after reconnecting. It keeps any copy you recreated locally.
- Moving or renaming a file no longer uploads its contents again when they are unchanged, even if you move it during an upload.
