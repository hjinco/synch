# Sync optimization

- [ ] **Adapt concurrency to device conditions.** On memory, low-battery or
  thermal warnings, start fewer jobs and let active work finish. Restore
  normal concurrency when the warnings clear.
- [ ] **Use WebSocket for small files in the CLI and Obsidian.** When the
  server advertises `socketFiles`, combine upload and commit in one request
  and download eligible files over the same connection. Compare latency
  with HTTP and check commit status before retrying after a disconnect.
- [ ] **Reduce disk reads on CLI uploads.** After planning, reread only the
  blocks the server needs. If the source changes, discard the plan and start
  over.
- [x] **Reuse local blocks on CLI downloads.** Verify blocks at the same
  offsets against the target manifest and fetch missing or mismatched blocks.
  Stage the result separately to protect concurrent edits.
- [ ] **Resume interrupted manifest downloads.** Verify the staged prefix
  against the requested revision before fetching the remaining blocks.
  Restart from scratch if the prefix cannot be verified.
