# Synch 0.8.3

Released 2026-12-21.

## Fixed

- [`f1fa1d8`](https://github.com/hjinco/synch/commit/f1fa1d85faad285c01a53034211ffcc1c04eea93) - Mobile sync can now create files, update attachments, rename files and apply deletions on storage that overwrites existing files during a copy. On these devices Synch writes directly without a replacement backup. An interruption or concurrent edit can cause data loss.
