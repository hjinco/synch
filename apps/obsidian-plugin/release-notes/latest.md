# Synch 0.8.7

Released 2026-12-23.

## Changed

- [`460cf41`](https://github.com/hjinco/synch/commit/460cf41356b51a8f38e4e1d146d9f998ee6dcb5f) - Reduced the plugin download size by shrinking the sync engine.

## Fixed

- [`2b5dd43`](https://github.com/hjinco/synch/commit/2b5dd4362743c147489d70325dd1eaae543fea1c) - Files deleted before a sync upgrade now reappear when another device restores them. If a new file already uses the same name, Synch keeps both files.
- [`0a28ae4`](https://github.com/hjinco/synch/commit/0a28ae4c881c7ae514b81853180ab8d0696cd6cb) - Fixed a sync stall when devices created or moved different files to the same path. Synch keeps both files and uses a conflict name when needed.
- [`0a28ae4`](https://github.com/hjinco/synch/commit/0a28ae4c881c7ae514b81853180ab8d0696cd6cb) - Fixed a case where sync reported completion while a file was still waiting for its destination.
- [`6fcda00`](https://github.com/hjinco/synch/commit/6fcda005af67bd8d43bc4c30d5778b726e7f4063) - Fixed sync stalls when files traded names offline or were edited after the swap. Each file keeps its history and latest contents.
- [`7bec9b9`](https://github.com/hjinco/synch/commit/7bec9b92aa0739f32fa382f7006fe34a26eaff7c) - Real-time sync now retries files that changed while Synch was reading them, even if you don’t edit them again.
- [`7bec9b9`](https://github.com/hjinco/synch/commit/7bec9b92aa0739f32fa382f7006fe34a26eaff7c) - Fixed a sync interruption when a file's modification time changed during verification but its contents stayed the same.
- [`e051c18`](https://github.com/hjinco/synch/commit/e051c18997e42cad317d4bb9fe3284b40f893220) - Fixed a sync stall when connecting a vault that already contains files at the same paths as the remote vault. Identical files now keep their remote history. Different versions follow your conflict settings.
- [`e00f469`](https://github.com/hjinco/synch/commit/e00f469b062173fea4767c38ed91eae839c9b4ce) - Fixed a sync failure when you excluded a folder containing a new note before its first upload. Other notes now sync while the draft stays local.
- [`b22aed8`](https://github.com/hjinco/synch/commit/b22aed890c6d49267ea53ad45aa218d5a26e7be4) - Fixed a loss of note history when you deleted a note, moved another note to its path, and edited it before sync finished starting. The moved note now keeps its own history after a reload.
- [`ed6c640`](https://github.com/hjinco/synch/commit/ed6c64052ad33b33d16ed778c3317c723ae14ba0) - A note now keeps its history if you rename it back and edit it before sync confirms the first rename. A note you create or move into its place keeps its own history.
- [`ed6c640`](https://github.com/hjinco/synch/commit/ed6c64052ad33b33d16ed778c3317c723ae14ba0) - Fixed a case where undoing a rename while another device edited the note required a second sync.
