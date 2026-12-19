# Vault key rotation

**Proposal · 2026-12-19** · After [Synch v3](sync-v3.md#e2ee).

Keep rotation disabled until the CLI and Obsidian can read older
revisions and recover interrupted transfers across key versions.

- [ ] **Vault keyring.** Resolve metadata and content keys independently
  by version in drafts, sessions, history and recovery. Retain keys
  needed by current files, v2 data, history and pending work. Defer
  affected operations when a required key is missing.
- [ ] **Writes and restores.** Use the current keys for new data. For
  renames and restores, encrypt metadata with the current key and keep
  the original content reference and key version. A password change
  that only rewraps the vault key leaves file ciphertext intact.
- [ ] **Transfer recovery.** Recheck keys on resume. After content key
  rotation, use fresh IDs for newly encrypted blocks and pages. Never
  reuse blocks or pages across content key versions.
- [ ] **Validation.** Read old content under new metadata, rotate during
  an interrupted upload and test restores racing with garbage collection.
  Verify that retained revisions remain readable on both clients.
