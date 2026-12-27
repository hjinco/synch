# Synch CLI

**Experimental.** Any update may change commands or the local database format and break compatibility with existing scripts or sync state.

Sync a vault directory from a terminal using the same encryption and sync engine as the Obsidian plugin. Build the standalone executable with the repository's pinned Rust toolchain.

```sh
cargo install --locked --path apps/cli
synch login --api-url https://api.synch.run
synch vault list
synch --vault ~/Notes vault connect
synch --vault ~/Notes sync
```

`login` prints a browser verification URL and device code. `vault connect` accepts `--vault-id <id>`, a vault name or ID, or prompts interactively when run in a terminal. It prompts for the vault password and accepts a line from standard input when used in a pipeline with `--vault-id <id>`. Commands default to the current directory. The API origin is selected from `--api-url`, `SYNCH_API_URL`, the saved login, the build-time `SYNCH_API_BASE_URL`, then `http://127.0.0.1:8787`. Each saved session belongs to its API origin.

| Command | Behavior |
| --- | --- |
| `login` | Authorize this CLI using a browser. |
| `logout` | Sign out and clear saved vault keys. |
| `vault list` | List remote vaults available to the signed-in account. |
| `vault connect [--vault-id <id> \| <vault>]` | Unlock the remote vault for the selected directory. |
| `vault disconnect` | Disconnect the directory and forget its saved vault key. Stop any running sync or watch process first. |
| `sync` | Scan the directory, reconcile edits with the server and exit. |
| `pull` | Download remote changes. Use a replica or backup staging directory because remote versions can overwrite local edits. |
| `watch` | Synchronize until interrupted or stopped by a terminal sync error. |
| `status` | Show the API server version, account, remote vault, cursor and pending changes. Older or unreachable servers show `unknown` for the version. Available while another process watches the vault. |

Disconnecting leaves local files and recovery data in place. Reconnecting to the same vault on the same server resumes the previous sync state. Connecting to a different vault or server starts a fresh replica and retires the previous one. **Review the folder before syncing. Its files can be uploaded to the new vault.** Use a separate directory to keep the two vaults independent.

The CLI sends its version in the WebSocket `hello` when syncing. If the server closes the connection with code `4406`, the command stops and asks you to update the CLI. This stops `watch` without reconnecting. The current CLI accepts older servers that omit `apiVersion` in `hello_ack`. Account commands and `status` do not require a sync version check.

If you host your own server, use `synch status` to check its version. See the [server update guide](../../docs/server-upgrade.md) for Cloudflare and Docker instructions.

## Local storage

The CLI and native apps use the same per-user Synch data directory.

| Platform | Default directory |
| --- | --- |
| macOS | `~/Library/Application Support/Synch` |
| Linux | `$XDG_DATA_HOME/synch` (defaults to `~/.local/share/synch`) |
| Windows | `%LOCALAPPDATA%\Synch` |

Set `SYNCH_DATA_DIR` to an absolute directory to select a separate profile. Use the same profile in all native clients working on a folder. The data directory and the vault must be separate directory trees.

Each connected folder gets its own local ID and `vaults/<local-id>/sync.sqlite`. The database stores the cursor, confirmed file revisions, encrypted blobs and recovery records for operations such as moves and deletes. For both v2 and v3 servers, the client queues ordinary file creations and edits in memory. Just before each commit, Synch records the file ID, mutation ID and encrypted request metadata so a restart can recover a lost reply. Confirmation replaces that record with the accepted revision. A new process scans the folder to rediscover unsynced changes. The adjacent `writer.lock` allows one native writer at a time. Run `synch status` to see the active state directory, including while `watch` is running.

`vaults.sqlite` records each folder’s filesystem identity and last connected path. A rename on the same volume retains the replica when the filesystem supplies a stable directory ID. Connect a copied or replaced folder to register a fresh replica. Login and unlocked keys are kept separately in `credentials.json`, with owner-only file permissions on Unix.

The vault holds temporary files for atomic installation and interrupted merges. Filesystems without a usable directory creation time or file ID also use a small identifier in `.synch/directory-id`. Synch excludes `.synch` and symlinks below the vault root. Incomplete scans stop before inaccessible files can be treated as deletions.

## Development

Install [cargo-nextest](https://nexte.st/docs/installation/pre-built-binaries/) for the test suite.

```sh
cargo run --locked -p synch-cli -- --help
cargo nextest run --locked -p synch-cli -p sync-native
pnpm build:cli
```

The release executable is `target/release/synch` (`synch.exe` on Windows).
