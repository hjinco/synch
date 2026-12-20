# Docker images

The existing `Dockerfile` and `docker-compose.yml` remain the source-build
deployment. `docker-compose.image.yml` is a standalone alternative using
`ghcr.io/hjinco/synch-api:latest`; do not combine the two files with multiple
`-f` arguments. Both use the same project name, service, and data volume.

See the [deployment guide](https://synch.run/self-hosting-docker/) for setup,
upgrades, and switching an existing installation without replacing its data.
When using the image file directly from this directory, include
`-f docker-compose.image.yml` in every Compose command, including upgrades.
Keep any existing project-name override when switching.

## Upgrading a Node installation to Bun

The image includes Bun. Keep the `synch-api` service, the Compose project name
and the existing `synch-data:/data` mount. Keep `PUBLIC_URL`, `BETTER_AUTH_SECRET`,
`SYNC_TOKEN_SECRET`, provider settings and the blob location unchanged. Clients
can keep their server URL, local vaults and keys.

1. Record the current image digest and stop the API. Back up the complete
   `/data` volume, including SQLite WAL files, and the project's `.env` file.
   Include any separate `BLOB_DISK_DIR` mount or take a matching S3 snapshot.
   Keep the backup private. Avoid `docker compose down -v`, which deletes volumes.
2. Update your image pin and use the pull and start commands below. For a
   source build, update the checkout and run `docker compose up -d --build`.
   Only one server should use the volume at a time.
3. Check `/health`, sign in and sync an existing note and attachment between
   devices. Check version history before resuming normal use.

The runtime change keeps `app.db`, `vaults/*.sqlite`, disk paths and S3 keys
in place. Older releases may need the normal database migrations on startup.
For rollback across migrations, stop the API, restore the matching database
and blob snapshots and start the recorded image. Preserve newer client edits
before restoring an older snapshot.

If your deployment overrides the container command with `node`, remove the
override to use the image default. Custom proxies should support chunked
HTTP/1.1 downloads and WebSocket upgrades.

Existing Compose files still work. To give active uploads time to finish
during a restart, add `stop_grace_period: 40s` under the `synch-api` service.
Both templates include this setting. The API allows 30 seconds for work to
finish and one more second after closing connections. [Compose defaults to
10 seconds](https://docs.docker.com/reference/compose-file/container-spec/#stop_grace_period)
before killing the process.

## Pin a release

Copy the `SYNCH_IMAGE` line from the **Deploy API** job summary into the
Compose project's `.env` file. For example, for Git tag `api-2026.12.13.1`:

```dotenv
SYNCH_IMAGE=ghcr.io/hjinco/synch-api:2026.12.13.1
```

Use a published version in place of the example. To upgrade, back up your
data, update the pin, then run:

```bash
docker compose -f docker-compose.image.yml pull
docker compose -f docker-compose.image.yml up -d
```

Omit `SYNCH_IMAGE` to continue following `latest` on pull. A date identifies
a release and does not indicate protocol or database compatibility. Switching
to an older image does not undo database migrations.

Check the running version with `synch status`, the Synch settings in Obsidian
for a self-hosted server, or the public `GET /health` response. Bun and
Cloudflare builds embed the `version` field from `apps/api/metadata.json`. A custom build
reports the version in its source tree, even if it includes local changes.

## Publishing

On `hjinco/synch`, **Deploy API** commits the updated `apps/api/metadata.json` to `main` before
testing and deploying that exact revision. The workflow needs permission to
push to `main`. A retry at the release commit reuses its version. If another
change reaches `main` before the release commit, start a new deployment.

A release commit can exist even if deployment fails. The workflow publishes
the image and advances the Cloudflare self-host branch `api-latest` only
after deployment, D1 migrations and the Docker upgrade check succeed. If you select `defer_migrations`, run the deployment again with that
option cleared to apply migrations and publish.

**API CI** still tests Docker upgrades on API changes. To try a commit before
publication, check it out and run `docker compose up -d --build` from `apps/api`.

To retry publication for the same commit, rerun the failed job in **Deploy API**.

The publishing job uses the repository's `GITHUB_TOKEN` with `contents: write`
for Git tags and `packages: write` for GHCR. It publishes a shared index for
`linux/amd64` and `linux/arm64` under three Docker tags:

- `YYYY.MM.DD` uses the UTC date when the release commit is prepared. Additional commits
  that day get `.1`, `.2`, and so on. Each version has a matching lightweight
  Git tag `api-YYYY.MM.DD[.N]` on the deployed commit. Obsidian plugin tags
  and GitHub Releases remain independent.
- `sha-<full-commit-SHA>` identifies the source commit. Retries reuse this
  index and the existing Git version even on a later date. For an immutable
  pin, use the image reference with `@sha256:...` from the job summary.
- `latest` advances only for the same revision or a descendant. A late retry
  cannot replace a newer revision. Missing revision metadata, divergent
  histories and registry errors block promotion.

Publication is serialized. The job builds the commit image if needed, pushes
the Git tag without force, copies the index by digest to the date tag, then
updates `latest`. A failed job can leave a Git tag before its Docker tag is
available. Rerun the job to complete publication. A conflicting date digest
or a missing commit image for an existing Git release stops publication.

## First publication

1. Run **Deploy API** on `main` with `defer_migrations` cleared.
2. Open the `synch-api` package settings under the `hjinco` GitHub account and
   set **Change visibility → Public**. GHCR packages are private on first
   publication even when the source repository is public. If the package
   already exists, ensure this repository has Actions write access to it.
3. Check anonymous access using an empty Docker credentials directory:

   ```bash
   docker_config="$(mktemp -d)"
   docker --config "$docker_config" pull ghcr.io/hjinco/synch-api:latest
   rm -rf "$docker_config"
   docker buildx imagetools inspect ghcr.io/hjinco/synch-api:latest
   ```

Confirm that both `linux/amd64` and `linux/arm64` are listed before announcing
image availability. Reference: [GitHub Container registry documentation](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry).
