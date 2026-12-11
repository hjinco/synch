# Encrypted sync E2E

Run from the repository root after [building the sync runtime](../../CONTRIBUTING.md#build-the-sync-runtime):

```sh
pnpm -C tests/sync-e2e test:e2e
SYNC_E2E_RUNTIME=node pnpm -C tests/sync-e2e test:e2e
SYNC_E2E_RUNTIME=cloudflare pnpm -C tests/sync-e2e test:e2e
pnpm -C tests/sync-e2e typecheck
```

Requires Node 24 and permission to listen on loopback ports. No deployed service,
Cloudflare credentials, Obsidian installation, or local `.env` is needed.

## Scope

The same scenarios use real `SyncRuntime`, event recording, encryption, HTTP and
WebSocket clients against either the production Node entry point (SQLite/libSQL
and disk blobs) or Wrangler's local Cloudflare runtime (workerd, D1, Durable
Objects and R2). Cloudflare bindings are derived from the production community
configuration with isolated local storage and test-only secrets. Managed billing,
email and subscription policy remain covered by the existing API integration tests.
These tests do not exercise Cloudflare's deployed network or Obsidian UI/Dexie.

Every test gets a fresh remote vault and independent in-memory client stores.
Vault keys are password wrapped using production crypto. The second device fetches
the wrapper from the server and unlocks it independently. Downloaded ciphertext is
compared with uploaded ciphertext and checked for fixture plaintext leakage; this
is a regression check, not a general proof that all server storage/logs are secret-free.

## Conflict contracts

- Independent text changes merge and converge without conflict copies.
- Overlapping text and binary changes preserve the remote file and a local conflict copy.
- Identical edits clear pending work without producing copies.
- Different new files at one path preserve both contents.
- Delete first, edit second: deletion remains canonical and the edit survives in a local copy.
- Edit first, delete second: the pending deletion yields to the remote edit.
- Rename versus edit: the first committed path/content stays canonical; the losing
  local content survives in a conflict copy. Both orders preserve the entry identity.
- A transport barrier holds an actual outgoing commit while the other device commits.
  The real server must reject the stale revision, and the engine must pull, rebase,
  re-encrypt and commit successfully.

Conflict copies are intentionally excluded from sync by the existing file policy.
Tests therefore assert canonical convergence and preservation on the conflicting
device separately. Repeated sync and reconnect must not add copies or pending work.
Wrong keys and modified blob responses must preserve the local file and pull cursor;
restoring the key/transport must allow the same update to complete.

## Execution and diagnostics

`sync-e2e.yml` is a reusable workflow that runs both runtimes. API deployment
(`api-deploy.yml`) and Obsidian plugin release (`release-obsidian-plugin.yml`)
both require it to succeed before their deployment or release job can start,
including version bumps and tag creation. It can also be run independently with
`workflow_dispatch`, without deploying or releasing anything.

Pull requests and pushes to `main` that change the sync runtime, its build inputs
or the test harness run both runtimes against the API from the same checkout.
These runs do not build a Docker image. Recursive unit tests skip this suite.

On failure, the suite prints each device's files, pending mutations, cursor,
errors, sync diagnostics and the local server log. All data and credentials are
synthetic. Servers and temporary storage are removed during teardown.

The network helper only delays actual messages or corrupts actual blob responses
for explicit failure tests. It never fabricates successful server responses or
implements server conflict policy. Scenario ordering uses completion conditions,
not timing sleeps; the server readiness probe polls the health endpoint.

Server/account provisioning and real transport are shared through
`@synch/sync-testkit`. E2E-specific wire capture and fault injection remain in
this suite. System performance measurements live in `benchmarks/sync`; E2E
assertion and scenario lifecycles are not reused as benchmark timing boundaries.

## Self-hosted Docker upgrade

API CI calls `sync-docker-upgrade.yml` for API changes. Deploy API also runs
this check on the selected commit before publishing the Docker image.
It builds the candidate image once, checks its health and tests the upgrade on
the same runner. API CI also requests this check when the Docker test or its
workflow changes. You can run it manually from Actions.
The first device writes an encrypted note to the currently published API. The test
stops that container and starts the candidate on the same Docker volume and URL.
A fresh device unlocks the vault with its password, reads the note, and edits it.
The original device reconnects and must receive the edit.

With Docker running, execute these commands from the repository root:

```sh
docker pull ghcr.io/hjinco/synch-api:latest
docker build -f apps/api/Dockerfile -t synch-api:ci .
pnpm -C tests/sync-e2e test:docker-upgrade
```

To replay a specific pair, set `SYNC_UPGRADE_FROM_IMAGE` and
`SYNC_UPGRADE_TO_IMAGE` to locally available image references. The pull step
in the upgrade workflow logs the digest of the published baseline. Each run creates and removes
its own containers and data volume.
