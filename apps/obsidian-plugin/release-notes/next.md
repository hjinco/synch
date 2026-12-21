# Next Obsidian plugin release

## Added

## Changed

## Fixed

- Fixed a sync stall when adding text to a note during an interrupted download. Sync can now verify shorter edits even when the interrupted version has left version history, provided a newer copy still contains it in full.
- Fixed a sync stall when a file was edited or recreated while a rename or deletion was awaiting confirmation.
- Fixed an issue where moving, deleting, or expanding a file during upload could leave other devices with an outdated copy.
- Fixed a sync stall when you changed or removed a file while an interrupted upload was being retried.
- Fixed a misleading integrity error when you saved a file again during upload without changing its size.
- Fixed a stall when adding text to a local note while sync was interrupted before creating a conflict copy.
- Fixed a stall when “Prefer remote” could resolve an interrupted conflict without creating an excluded copy.
