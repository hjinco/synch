# Next Obsidian plugin release

## Added

## Changed

## Fixed

- Fixed an `Unresolved v3 revision` error when you kept typing during an upload. Synch now syncs the latest save automatically.
- Fixed a sync stall when two files swapped names on one device and the same file was edited on both devices.
- Fixed an early sync completion report when you saved another edit during manual sync.
- Improved collaborator presence caret label readability by automatically selecting high-contrast light or dark text for each presence color.
- Reduced editor overhead while typing by skipping redundant collaborator presence updates and decoration rebuilds when remote presence has not changed.
