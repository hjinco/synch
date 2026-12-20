# Next Obsidian plugin release

## Added

- Encrypted Setup URI (`obsidian://synch-setup`) and locally generated QR code onboarding to export and import server URL and vault encryption key using a short transfer passphrase.
- Read-only active server summary row in Synch settings after sign-in showing the server URL, self-hosted server version, and an **Export device setup** action when a remote vault is connected.

## Changed

- Saving a custom server URL or importing a Setup URI now verifies `/health` (`synch-api`) before saving, blocking unreachable or invalid servers with a clear error message.

## Fixed
