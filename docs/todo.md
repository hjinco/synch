# TODO

- [ ] **Verify the cause of [#89](https://github.com/hjinco/synch/issues/89).**
  Look for `file_snapshot_reverified` (ctime changed, hashes matched) or
  `file_snapshot_changed` (verification failed) on the affected device.
  If another cause is confirmed, remove the logging and per-file deferral
  added for #89. Keep the original snapshot checks.
