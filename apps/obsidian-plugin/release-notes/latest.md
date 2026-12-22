# Synch 0.8.6

Released 2026-12-22.

## Changed

- [`89ff533`](https://github.com/hjinco/synch/commit/89ff533369e5e528ca1fa2a3dd57c34571269a65) - The Obsidian plugin no longer lets you request or approve vault password recovery. Invited members can still request access and set their first password.
- [`2f1dce2`](https://github.com/hjinco/synch/commit/2f1dce2bd2fa39d6fd3f4fb30d8e15f093885a1e) - The Connect Vault list uses shorter rows and shows a spinner in place of the arrow while opening a vault. The shared vault hint and Refresh button have been removed.
- [`b8f29ff`](https://github.com/hjinco/synch/commit/b8f29ffc75facaf4858a14743200429f22a69ad9) - Vaults with many small files sync faster, both on the first sync and when you edit many notes at once. Sync groups local database updates, avoids repeated lookups during uploads and sends more notes in parallel on desktop. On computers with at least 8 GiB of RAM, it can use up to 1 GiB for transfers.
- [`0e204aa`](https://github.com/hjinco/synch/commit/0e204aabefebc47d25c2e32831d01964c0ea7524) - Copying a folder of notes into an open vault now queues the new files faster, even when many changes are waiting to sync.
- [`12b0440`](https://github.com/hjinco/synch/commit/12b0440e8a81d6bbf514353759c01decb6f6aa50) - Moving or deleting large folders on desktop now takes fewer round trips to the server.

## Fixed

- [`35fb687`](https://github.com/hjinco/synch/commit/35fb687d56807016488a5e52a3bce254a556da1c) - Synch now checks the contents again if only a file’s creation time changes during a read. The diagnostic log shows whether the contents matched. Other files keep syncing if the check fails.
- [`b155060`](https://github.com/hjinco/synch/commit/b1550605f961064782e551ecebd1630846e8541c) - Fixed a sync stall when adding text to a note during an interrupted download, including when the new text was much larger than the original note. Sync can now verify shorter edits even when the interrupted version has left version history, provided a newer copy still contains it in full.
- [`77f9973`](https://github.com/hjinco/synch/commit/77f9973d533d0cb38795168adb51c03f860967dc) - Fixed missed edits when a file was recreated during a rename or deletion, including large files. Reusing the original name now works even if you delete the moved file or edit it on two devices before sync finishes.
- [`650442f`](https://github.com/hjinco/synch/commit/650442f8699cc00f558be63b9d9b00042e0036f8) - Fixed duplicate file errors when moving a file back and saving it before an upload or rename was confirmed. After a restart, sync protects the destination of a remote move and can resume if the file moves again and its original name is reused.
- [`50898f1`](https://github.com/hjinco/synch/commit/50898f1df691c89032f9083064f2e768fed48432) - Fixed sync stalls when two devices moved the same file and one restored its original name or used that name for a new file. The interrupted move can finish even if the new file synced first.
- [`e24695e`](https://github.com/hjinco/synch/commit/e24695e0ff35f08ac351cc6a24517bab2c23de11) - Fixed a sync stall when a moved note was edited during a merge. Adding text just before or after the merged content was saved now survives a restart.
- [`ce6fead`](https://github.com/hjinco/synch/commit/ce6fead9dc3bf90d9ba12f667f61a47af4dc387a) - Fixed an issue where moving, deleting, or expanding a file during upload could leave other devices with an outdated copy.
- [`7c6622f`](https://github.com/hjinco/synch/commit/7c6622f02502bbe3b877f71d4bfef0b79ab81a16) - Fixed a sync stall after an edit, deletion, or reversed rename interrupted an upload. Sync now picks up a save made while a rename was being cancelled and keeps the original file history.
- [`f8e0920`](https://github.com/hjinco/synch/commit/f8e0920d37cb4cbc86f653660d54bd2053ac4a5e) - Fixed a loss of history when moving a file several times during upload, even after more than a day offline. History follows the last saved destination across restarts and large scans. Sync uses delayed rename notifications to distinguish identical copies and keeps a replacement’s history separate if you delete the moved file or reuse its old name. Abandoned uploads release their storage reservations on reconnect.
- [`fa2feeb`](https://github.com/hjinco/synch/commit/fa2feeb5429bfac65a6556ab5a57c7f026ac8c08) - Fixed a loss of file history when moving a file to a name whose previous owner was still syncing a move or deletion. If another device edited the deleted file, sync keeps both files.
- [`1a15ba5`](https://github.com/hjinco/synch/commit/1a15ba5ee08caa4f298d099dd632dc1ab5310c52) - Fixed a misleading integrity error when you saved a file again during upload without changing its size.
- [`0b2c7a2`](https://github.com/hjinco/synch/commit/0b2c7a2d06e28a119e4c93e057ce8d82f6755233) - Fixed a stall when adding text just before or after sync created a conflict copy. Both the new text and the conflict copy are preserved even if the note was renamed or its previous name was reused.
- [`1e15258`](https://github.com/hjinco/synch/commit/1e15258c216709061ec8ca49258f7edb96d9e5bf) - Fixed a stall when “Prefer remote” could resolve an interrupted conflict without creating an excluded copy.
- [`843acd5`](https://github.com/hjinco/synch/commit/843acd58eef9c280914211c040833aab6a0edc6d) - Fixed an issue where an interrupted conflict recovery could restore an older copy of a note after you edited it.
