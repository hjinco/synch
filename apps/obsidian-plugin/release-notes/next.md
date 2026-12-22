# Next Obsidian plugin release

## Added

## Changed

- The Obsidian plugin no longer lets you request or approve vault password recovery. Invited members can still request access and set their first password.
- The Connect Vault list uses shorter rows and shows a spinner in place of the arrow while opening a vault. The shared vault hint and Refresh button have been removed.
- Vaults with many small files sync faster, both on the first sync and when you edit many notes at once. Sync groups local database updates, avoids repeated lookups during uploads and sends more notes in parallel on desktop. On computers with at least 8 GiB of RAM, it can use up to 1 GiB for transfers.
- Copying a folder of notes into an open vault now queues the new files faster, even when many changes are waiting to sync.
- Moving or deleting large folders on desktop now takes fewer round trips to the server.

## Fixed

- Synch now checks the contents again if only a file’s creation time changes during a read. The diagnostic log shows whether the contents matched. Other files keep syncing if the check fails.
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
