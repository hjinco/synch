# Next Obsidian plugin release

## Added

## Changed

- Reduce memory use when syncing large attachments. Desktop now reads large files in smaller pieces during scans and uploads, and tracks edits made during consecutive renames. Sync checks the modification time before skipping an oversized upload. Downloads now keep recovery data in binary form. Finish any interrupted downloads before downgrading the plugin.
- New shared vault key requests use hybrid post-quantum encryption. Update the server and both participants’ plugins before requesting or approving access. Restart any unfinished requests. Existing vaults and passwords keep working.

## Fixed

- Keep the sync status from showing “up to date” while a manual sync is starting or a local upload is waiting to run.
