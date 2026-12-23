# Next Obsidian plugin release

## Added

## Changed

- Reduced the plugin download size by shrinking the sync engine.

## Fixed

- Files deleted before a sync upgrade now reappear when another device restores them. If a new file already uses the same name, Synch keeps both files.
- Fixed a sync stall when devices created or moved different files to the same path. Synch keeps both files and uses a conflict name when needed.
- Fixed a case where sync reported completion while a file was still waiting for its destination.
- Fixed sync stalls when files traded names offline or were edited after the swap. Each file keeps its history and latest contents.
- Real-time sync now retries files that changed while Synch was reading them, even if you don’t edit them again.
- Fixed a sync interruption when a file's modification time changed during verification but its contents stayed the same.
- Fixed a sync stall when connecting a vault that already contains files at the same paths as the remote vault. Identical files now keep their remote history. Different versions follow your conflict settings.
- Fixed a sync failure when you excluded a folder containing a new note before its first upload. Other notes now sync while the draft stays local.
- Fixed a loss of note history when you deleted a note, moved another note to its path, and edited it before sync finished starting. The moved note now keeps its own history after a reload.
- A note now keeps its history if you rename it back and edit it before sync confirms the first rename. A note you create or move into its place keeps its own history.
- Fixed a case where undoing a rename while another device edited the note required a second sync.
