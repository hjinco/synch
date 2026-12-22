# Next Obsidian plugin release

## Added

## Changed

## Fixed

- Fixed a loss of note history when you deleted a note, moved another note to its path, and edited it before sync finished starting. The moved note now keeps its own history after a reload.
- A note now keeps its history if you rename it back and edit it before sync confirms the first rename. A note you create or move into its place keeps its own history.
- Fixed a case where undoing a rename while another device edited the note required a second sync.
