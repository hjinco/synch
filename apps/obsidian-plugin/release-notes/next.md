# Next Obsidian plugin release

## Added

## Changed

## Fixed

- Fixed a sync stall when adding text to a note before or after an interrupted download. Sync checks the interrupted version before treating a shorter file as a local edit, even if a newer version has arrived.
- Fixed a sync stall when a file was edited or recreated while a rename or deletion was awaiting confirmation.
- Fixed a misleading integrity error when you saved a file again during upload without changing its size.
- Fixed a stall when adding text to a local note while sync was interrupted before creating a conflict copy.
