# Update your self-hosted Synch server

English · [한국어](i18n/server-upgrade.ko.md) · [日本語](i18n/server-upgrade.ja.md) · [Deutsch](i18n/server-upgrade.de.md) · [简体中文](i18n/server-upgrade.zh-CN.md) · [繁體中文](i18n/server-upgrade.zh-TW.md)

Check the server version in Synch settings or run `synch status`. If you already use **2026.12.15 or later**, your server meets the requirement. Synch Cloud users can skip this guide.

If you see an upgrade notice, sync still works during the one-month grace period. Update the server by the date in the notice, or send this guide to your administrator. Plugin releases after the grace period will pause sync on older servers and keep your local edits.

## Before the upgrade

1. Before updating the server, install the latest Synch plugin and CLI on every device where you use them. Older clients may be unable to sync after the update.
2. Finish syncing where possible and keep a separate copy of any unsynced files. If sync has already paused, keep the vault connected and leave local changes in place.
3. Back up the server database, file storage and configuration together. Keep the same server URL and storage when upgrading.

## Upgrade the server

**Cloudflare** — In your deployment repository, open **Actions → Update Synch server → Run workflow**. Check the summary for required secrets and confirm the deployment succeeded. See [Cloudflare update instructions](../apps/api/README.md#self-hosted-cloudflare-updates) for configuration conflicts.

**Docker** — Choose server version **2026.12.15 or later**. If you pin an image, update `SYNCH_IMAGE` in `.env`. Use the existing Compose project and data volume. For the prebuilt image, run these commands in your project directory, adjusting the filename if you renamed it.

```sh
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
```

If you build from source, check out the release and run `docker compose up -d --build` from `apps/api`. See [Docker upgrade instructions](../apps/api/DOCKER.md).

## Verify sync

Confirm that the running server reports **2026.12.15 or later**. Reconnect and sync. Check that the notice disappears and a test note reaches a second device. If sync stays paused, check the server URL and running version. Once a device has connected to the updated server, it will pause sync if that server goes back to a version below 2026.12.15.
