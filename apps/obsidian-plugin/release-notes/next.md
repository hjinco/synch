# Next Obsidian plugin release

## Added

- On v3 vaults, Synch can upload local renames and deletions without reuploading unchanged files. Remote changes that require moving a local file remain pending in Obsidian.

## Changed

## Fixed

- Fixed duplicate error notifications when Synch failed to connect to the server.
- Queued uploads no longer try to refresh sign-in credentials after the sync connection closes.
- If the server disconnects while Synch checks for changes after restoring a file version, Synch now shows the reason the server provided.
