# Next Obsidian plugin release

## Added

- When sync is enabled for a connected vault, a notice with a spinner appears as Obsidian opens and disappears as soon as the first sync finishes.

## Changed

- Plugin sign-in, session checks, and sign-out use the new authentication routes and still work with older self-hosted servers.

- Synch loads faster when opening Obsidian on a slow connection. Server and sign-in checks run in the background before sync starts.

## Fixed

- Files renamed and edited during startup keep their version history across sign-in, plugin reloads, and temporary read errors, even if another file briefly uses the old name.
- Switching vaults during startup no longer lets a delayed response interrupt the new connection.
- Manual sync can share the startup scan while still picking up recent changes in included hidden folders and vault settings.
- Restored version history keeps its place when sync starts. On a paused device, you can refresh history and switch back to Obsidian without interrupting the request.
- Diagnostic logs retain the previous session after a quick plugin reload and can be cleared when device storage is unavailable.
- Version history shows the no-changes message when both files are empty.
- Vault connection and sharing buttons show a single Obsidian loading spinner while a request is in progress.
