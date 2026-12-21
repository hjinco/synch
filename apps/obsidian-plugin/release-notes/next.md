# Next Obsidian plugin release

## Added

## Changed

- Moving or deleting many files syncs faster because Synch sends independent changes together.
- Synch uploads and downloads small files in batches on supported servers to reduce requests during the first sync.
- Synch checks new files in batches and saves progress during large downloads, so an interrupted first sync can resume without rechecking the whole vault.
- Large attachments with consecutive identical blocks now need fewer downloads.
- Synch reuses file hashes from the local scan to prepare new small files for upload faster.
- During a large sync, Synch gives recently saved notes priority as soon as it can safely upload them.

## Fixed
