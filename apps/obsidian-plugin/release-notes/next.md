# Next Obsidian plugin release

## Added

## Changed

- Synch rechecks unchanged notes faster and reads the vault connection once when preparing a batch of new notes.
- Synch transfers small attachments in parallel batches and adjusts the number of requests as network conditions change.
- When syncing many notes, Synch checks paths and saves progress in fewer local database transactions.
- Moving or deleting many files syncs faster because Synch sends independent changes together.
- First sync is faster for vaults with many small notes. On supported servers, Synch prepares the next notes while a batch uploads or downloads.
- Synch checks new files in batches and saves progress during large downloads, so an interrupted first sync can resume without rechecking the whole vault.
- Large attachments with consecutive identical blocks now need fewer downloads.
- Synch reuses file hashes from the local scan to prepare new small files for upload faster.
- During a large sync, Synch gives recently saved notes priority as soon as it can safely upload them.

## Fixed

- Large syncs on high-latency connections no longer slow down just because a new page of files enters the transfer queue.
