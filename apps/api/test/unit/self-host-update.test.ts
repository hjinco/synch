// Contract tests for scripts/self-host-update.mjs, the sync step of the
// self-hosted "Update Synch server" workflow. The script is executed as a
// child process, exactly as the workflow runs it.
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "jsonc-parser";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const config = "wrangler.jsonc";
const state = ".github/self-host-sync.json";
const apiDir = fileURLToPath(new URL("../../", import.meta.url).href);

let workDir: string;
let upstreamDir: string;
let repoDir: string;

function write(rootDir: string, relPath: string, contents: string) {
  const absPath = path.join(rootDir, relPath);
  mkdirSync(path.dirname(absPath), { recursive: true });
  writeFileSync(absPath, contents);
}

function read(rootDir: string, relPath: string) {
  return readFileSync(path.join(rootDir, relPath), "utf8");
}

function runSync(expectedStatus = 0, summary?: string) {
  const env = { ...process.env };
  if (summary) env.GITHUB_STEP_SUMMARY = summary;
  else delete env.GITHUB_STEP_SUMMARY;
  const script = path.join(workDir, "scripts/self-host-update.mjs");
  const result = spawnSync(process.execPath, [script, upstreamDir, repoDir], {
    encoding: "utf8",
    env,
  });
  expect(result.status, result.stderr).toBe(expectedStatus);
  return `${result.stdout}${result.stderr}`;
}

beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), "self-host-update-"));
  // Like the downloaded archive, this directory has no installed packages.
  cpSync(path.join(apiDir, "scripts"), path.join(workDir, "scripts"), { recursive: true });
  upstreamDir = path.join(workDir, "upstream");
  repoDir = path.join(workDir, "repo");
  mkdirSync(upstreamDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  write(upstreamDir, config, "{}");
  write(repoDir, config, "{}");
});

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

describe("self-host-update sync script", () => {
  it("mirrors added, updated, and deleted files from upstream", () => {
    write(upstreamDir, "src/index.ts", "new entrypoint");
    write(upstreamDir, "src/added.ts", "added upstream");
    write(repoDir, "src/index.ts", "old entrypoint");
    write(repoDir, "src/removed.ts", "removed upstream");

    runSync();

    expect(read(repoDir, "src/index.ts")).toBe("new entrypoint");
    expect(read(repoDir, "src/added.ts")).toBe("added upstream");
    expect(existsSync(path.join(repoDir, "src/removed.ts"))).toBe(false);
  });

  it("leaves unchanged Wrangler text and deployment workflows intact", () => {
    write(upstreamDir, "wrangler.jsonc", '{ "name": "synch-api" }');
    write(upstreamDir, ".github/workflows/self-host-update.yml", "name: Update Synch server # v2");
    write(repoDir, "wrangler.jsonc", '{ "name": "my-api", "database_id": "abc" }');
    write(repoDir, ".github/workflows/self-host-update.yml", "name: Update Synch server # v1");

    runSync();

    expect(read(repoDir, "wrangler.jsonc")).toBe('{ "name": "my-api", "database_id": "abc" }');
    expect(read(repoDir, ".github/workflows/self-host-update.yml")).toBe(
      "name: Update Synch server # v1",
    );
  });

  it("keeps local-only artifacts that are not committed upstream", () => {
    write(upstreamDir, "src/index.ts", "entrypoint");
    write(repoDir, "src/index.ts", "entrypoint");
    write(repoDir, ".env", "SECRET=1");
    write(repoDir, ".dev.vars", "SECRET=2");
    write(repoDir, "node_modules/pkg/index.js", "module");

    runSync();

    expect(read(repoDir, ".env")).toBe("SECRET=1");
    expect(read(repoDir, ".dev.vars")).toBe("SECRET=2");
    expect(read(repoDir, "node_modules/pkg/index.js")).toBe("module");
  });

  it("mirrors committed .example files even though real env files are local-only", () => {
    write(upstreamDir, ".env.example", "KEY=updated");
    write(repoDir, ".env.example", "KEY=old");
    write(repoDir, ".dev.vars.example", "removed upstream");
    write(repoDir, ".env", "SECRET=1");

    runSync();

    expect(read(repoDir, ".env.example")).toBe("KEY=updated");
    expect(existsSync(path.join(repoDir, ".dev.vars.example"))).toBe(false);
    expect(read(repoDir, ".env")).toBe("SECRET=1");
  });

  it("mirrors the tracked browser crypto deployment artifact", () => {
    write(upstreamDir, "public/vault-crypto.js", "current bundle");
    write(repoDir, "public/vault-crypto.js", "stale bundle");

    runSync();

    expect(read(repoDir, "public/vault-crypto.js")).toBe("current bundle");
  });

  it("preserves main updaters silently but still reports other workflow changes", () => {
    const workflow = ".github/workflows/self-host-update.yml";
    const latest = read(apiDir, workflow);
    expect(latest).toContain("refs/heads/api-latest.tar.gz");
    const legacy = latest.replace("refs/heads/api-latest.tar.gz", "refs/heads/main.tar.gz");
    write(upstreamDir, workflow, latest);
    write(repoDir, workflow, legacy);
    expect(runSync()).not.toContain("WARNING:");
    expect(read(repoDir, workflow)).toBe(legacy);

    write(upstreamDir, workflow, `${latest}# upstream change\n`);
    expect(runSync()).toContain("WARNING:");
  });

  it("warns when upstream workflow files drift from the clone", () => {
    write(upstreamDir, ".github/workflows/self-host-update.yml", "v2");
    write(repoDir, ".github/workflows/self-host-update.yml", "v1");

    const output = runSync();

    expect(output).toContain("WARNING:");
    expect(output).toContain(".github/workflows/self-host-update.yml");
  });

  it("does not warn about workflows when the clone matches upstream", () => {
    write(upstreamDir, ".github/workflows/self-host-update.yml", "v1");
    write(repoDir, ".github/workflows/self-host-update.yml", "v1");

    const output = runSync();

    expect(output).not.toContain("WARNING:");
  });

  it("warns when the active workflow has not been installed", () => {
    write(upstreamDir, ".github/workflows/self-host-update.yml", "v1");

    const output = runSync();

    expect(output).toContain("WARNING:");
    expect(output).toContain(".github/workflows/self-host-update.yml");
  });

  it("reports no changes when the clone already matches upstream", () => {
    write(upstreamDir, "src/index.ts", "entrypoint");
    write(repoDir, "src/index.ts", "entrypoint");

    // First run may record sync state; the second run must be a no-op.
    runSync();
    const output = runSync();

    expect(output).not.toMatch(/^(add|update|delete): /m);
  });
});

describe("Wrangler configuration updates", () => {
  it("removes the old managed template without deleting local named environments", () => {
    const managed = { main: "managed.ts" };
    const staging = { name: "my-staging" };
    write(repoDir, state, JSON.stringify({ upstreamWrangler: { env: { managed } } }));
    write(repoDir, config, JSON.stringify({ env: { managed, staging } }));
    runSync();
    expect(parse(read(repoDir, config))).toEqual({ env: { staging } });
    expect(runSync()).toContain("Already up to date.");
  });

  it("detaches divergent legacy queues from Community updates and keeps the local values (#83)", () => {
    const purge = { binding: "VAULT_PURGE_QUEUE", queue: "synch-vault-purge" };
    const retention = {
      binding: "RETENTION_NOTIFICATION_QUEUE",
      queue: "synch-retention-notification",
    };
    const legacy = (producers: (typeof purge)[]) => ({
      env: {
        managed: { queues: { producers, consumers: producers.map(({ queue }) => ({ queue })) } },
      },
    });
    const local = legacy([purge]);
    write(repoDir, config, JSON.stringify(local));
    write(repoDir, state, JSON.stringify({ upstreamWrangler: legacy([purge, retention]) }));
    write(upstreamDir, config, JSON.stringify({ main: "community.ts" }));
    write(upstreamDir, "wrangler.managed.jsonc", JSON.stringify(legacy([retention]).env.managed));

    expect(runSync()).toContain("Kept your local `env.managed`");
    const updated = read(repoDir, config);
    expect(parse(updated)).toEqual({ ...local, main: "community.ts" });
    expect(JSON.parse(read(repoDir, state))).toEqual({
      upstreamWrangler: { main: "community.ts" },
    });

    write(upstreamDir, "wrangler.managed.jsonc", "{}");
    runSync();
    expect(read(repoDir, "wrangler.managed.jsonc")).toBe("{}");
    expect(read(repoDir, config)).toBe(updated);
    expect(runSync()).toContain("Already up to date.");
  });

  it("preserves a local managed environment when there is no saved template", () => {
    const local = { env: { managed: { vars: { CUSTOM: true } } } };
    write(repoDir, config, JSON.stringify(local));
    runSync();
    expect(parse(read(repoDir, config))).toEqual(local);
    expect(runSync()).toContain("Already up to date.");
  });

  it("ships the current standalone JSONC parser for workflows without node_modules", () => {
    const build = path.join(apiDir, "scripts/build-update-parser.mjs");
    const result = spawnSync(process.execPath, [build, "--check"], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
  });

  it("upgrades a hash-only deployment to the real template and keeps local settings", () => {
    const template = read(apiDir, config);
    write(upstreamDir, config, template);
    write(repoDir, "src/index.ts", "old forwarding entrypoint");
    write(repoDir, state, JSON.stringify({ upstreamHashes: { [config]: "old" } }));
    write(
      repoDir,
      config,
      `{
			// Keep this custom domain.
			"routes": [{ "pattern": "notes.example.org", "custom_domain": true }],
			"name": "my-worker",
			"main": "src/index.ts",
			"build": { "command": "pnpm run build:public", "watch_dir": "./web" },
			"vars": {
				"SELF_HOSTED": true,
				// Keep a month of history.
				"VERSION_HISTORY_RETENTION_DAYS": 30,
			},
			"d1_databases": [{ "binding": "DB", "database_id": "private-id", "database_name": "mine" }],
			"r2_buckets": [{ "binding": "SYNC_BLOBS", "bucket_name": "my-bucket" }],
		}`,
    );
    runSync();
    const updated = read(repoDir, config);
    expect(updated).toContain("// Keep this custom domain.");
    expect(updated).toMatch(/\/\/ Keep a month of history\.\s*"VERSION_HISTORY_RETENTION_DAYS"/);
    const result: unknown = parse(updated);
    expect(result).toMatchObject({
      name: "my-worker",
      main: "src/deploy/targets/cloudflare-community/worker.ts",
      build: {
        command: "pnpm run build:public",
        watch_dir: expect.arrayContaining(["./web", "./vite.config.mts"]),
      },
      routes: [{ pattern: "notes.example.org", custom_domain: true }],
      vars: { VERSION_HISTORY_RETENTION_DAYS: 30, SYNC_TOKEN_TTL_SECONDS: 120 },
      d1_databases: [
        {
          binding: "DB",
          database_id: "private-id",
          database_name: "mine",
          migrations_dir: "drizzle",
        },
      ],
      r2_buckets: [{ binding: "SYNC_BLOBS", bucket_name: "my-bucket" }],
    });
    expect(result).not.toHaveProperty("vars.SELF_HOSTED");
    expect(existsSync(path.join(repoDir, "src/index.ts"))).toBe(false);
    expect(JSON.parse(read(repoDir, state))).toEqual({ upstreamWrangler: parse(template) });
    expect(runSync()).toContain("Already up to date.");
    expect(read(repoDir, config)).toBe(updated);
  });

  it("migrates forwarding paths with a saved template and leaves custom entrypoints alone", () => {
    const template = { main: "community.ts", env: { managed: { main: "managed.ts" } } };
    write(upstreamDir, config, JSON.stringify(template));
    write(repoDir, state, JSON.stringify({ upstreamWrangler: template }));
    write(
      repoDir,
      config,
      JSON.stringify({
        main: "./src/index.ts",
        env: {
          managed: { main: "src/index.ts" },
          staging: { main: "./src/index.ts" },
          custom: { main: "custom.ts" },
        },
      }),
    );
    runSync();
    expect(parse(read(repoDir, config))).toEqual({
      main: "community.ts",
      env: {
        managed: { main: "managed.ts" },
        staging: { main: "community.ts" },
        custom: { main: "custom.ts" },
      },
    });
    expect(runSync()).toContain("Already up to date.");
  });

  it("keeps an OIDC deployment's required secrets on the first merge and on retry", () => {
    const required = ["BETTER_AUTH_SECRET", "SYNC_TOKEN_SECRET", "OIDC_CLIENT_SECRET"];
    const local = { vars: { AUTH_EMAIL_PASSWORD: "disabled" }, secrets: { required } };
    const upstream = {
      secrets: { required: ["AUTH_ALLOWED_EMAILS", "BETTER_AUTH_SECRET", "SYNC_TOKEN_SECRET"] },
    };
    write(repoDir, config, JSON.stringify(local));
    write(upstreamDir, config, JSON.stringify(upstream));
    const summary = path.join(workDir, "summary");
    runSync(0, summary);
    expect(read(workDir, "summary")).toContain("secrets.required");
    expect(parse(read(repoDir, config))).toEqual(local);
    expect(JSON.parse(read(repoDir, state))).toEqual({ upstreamWrangler: upstream });
    expect(runSync()).toContain("Already up to date.");
  });

  it("preserves omitted and empty secret lists but imports a new environment intact", () => {
    const secrets = { required: ["AUTH_ALLOWED_EMAILS"] };
    const local = {
      vars: { AUTH_ALLOWED_EMAILS: "owner@example.org" },
      env: { staging: { secrets: { required: [] } } },
    };
    write(repoDir, config, JSON.stringify(local));
    write(
      upstreamDir,
      config,
      JSON.stringify({ secrets, env: { staging: { secrets }, managed: { secrets } } }),
    );
    expect(runSync()).toContain("env.staging.secrets.required");
    expect(parse(read(repoDir, config))).toEqual({
      ...local,
      env: { ...local.env, managed: { secrets } },
    });
    expect(runSync()).toContain("Already up to date.");
  });

  it("rejects cross-type storage collisions before mirroring and allows a renamed retry", () => {
    const db = { binding: "ARCHIVE", database_name: "local-db" };
    const bucket = { binding: "ARCHIVE", bucket_name: "archive" };
    const local = JSON.stringify({ d1_databases: [db] });
    write(repoDir, config, local);
    runSync();
    const baseline = read(repoDir, state);
    write(upstreamDir, config, JSON.stringify({ r2_buckets: [bucket] }));
    write(upstreamDir, "new.ts", "new");
    const output = runSync(1);
    expect(output).toContain("ARCHIVE");
    expect(output).toContain("d1_databases");
    expect(output).toContain("r2_buckets");
    expect(output).not.toContain("local-db");
    expect(read(repoDir, config)).toBe(local);
    expect(read(repoDir, state)).toBe(baseline);
    expect(existsSync(path.join(repoDir, "new.ts"))).toBe(false);

    const renamed = { ...db, binding: "LOCAL_ARCHIVE" };
    write(repoDir, config, JSON.stringify({ d1_databases: [renamed] }));
    runSync();
    expect(parse(read(repoDir, config))).toEqual({ d1_databases: [renamed], r2_buckets: [bucket] });
    expect(runSync()).toContain("Already up to date.");
  });

  it.each([
    [{ vars: { SHARED: "private-value" } }, { secrets: { required: ["SHARED"] } }],
    [
      { durable_objects: { bindings: [{ name: "SHARED", class_name: "Coordinator" }] } },
      { queues: { producers: [{ binding: "SHARED", queue: "jobs" }] } },
    ],
    [{ kv_namespaces: [{ binding: "SHARED", id: "local" }] }, { assets: { binding: "SHARED" } }],
    [
      { assets: { binding: "SHARED" } },
      { env: { staging: { vars: { SHARED: "private-value" } } } },
    ],
  ])("checks the merged binding namespace for %j and %j", (local, upstream) => {
    write(repoDir, config, JSON.stringify(local));
    runSync();
    write(upstreamDir, config, JSON.stringify(upstream));
    const output = runSync(1);
    expect(output).toContain("SHARED");
    expect(output).not.toContain("private-value");
  });

  it("keeps independent binding namespaces and ignores arbitrary JSON variable contents", () => {
    const local = { vars: { binding: "SHARED", json: { binding: "SHARED" }, SHARED: "local" } };
    const upstream = { env: { managed: { secrets: { required: ["SHARED"] } } } };
    write(repoDir, config, JSON.stringify(local));
    write(upstreamDir, config, JSON.stringify(upstream));
    runSync();
    expect(parse(read(repoDir, config))).toEqual({ ...local, ...upstream });
  });

  it("keeps adjacent comments when deleting middle, last and only properties", () => {
    const local = `{
			"vars": {
				"keep": 1, // keep this explanation, too
				"middle": 2 /* , */,
				/* a second setting */ "other": 3 /* keep, too */,
				"last": 4
			},
			"build": { /* keep this note */ "watch_dir": "web", }
		}`;
    const upstream = { vars: { keep: 1, other: 3 }, build: {} };
    write(
      repoDir,
      state,
      JSON.stringify({ upstreamWrangler: parse(local, [], { allowTrailingComma: true }) }),
    );
    write(repoDir, config, local);
    write(upstreamDir, config, JSON.stringify(upstream));
    runSync();
    const updated = read(repoDir, config);
    expect(parse(updated)).toEqual(upstream);
    expect(updated).toContain("// keep this explanation, too");
    expect(updated).toContain("/* a second setting */");
    expect(updated).toContain("/* keep, too */");
    expect(updated).toContain("/* keep this note */");
    expect(runSync()).toContain("Already up to date.");
  });

  it("merges independent edits, upstream deletions, local deletions and matching changes", () => {
    const original = {
      main: "old",
      vars: { edited: 1, removed: 2, localDelete: 3, same: 4 },
      migrations: [],
    };
    write(upstreamDir, config, JSON.stringify(original));
    write(repoDir, config, JSON.stringify(original));
    runSync();
    write(
      repoDir,
      config,
      JSON.stringify({
        ...original,
        vars: { edited: 9, removed: 2, same: 5, url: "https://example.org/*" },
      }),
    );
    write(
      upstreamDir,
      config,
      JSON.stringify({
        main: "next",
        vars: { edited: 1, localDelete: 3, same: 5, added: true },
        migrations: [{ tag: "v1" }],
      }),
    );
    runSync();
    expect(parse(read(repoDir, config))).toEqual({
      main: "next",
      vars: { edited: 9, same: 5, added: true, url: "https://example.org/*" },
      migrations: [{ tag: "v1" }],
    });
  });

  it("matches resources by binding and pins deployment identities even when defaults change", () => {
    const db = { binding: "DB", database_name: "original", migrations_dir: "old" };
    const bucket = { binding: "SYNC_BLOBS", bucket_name: "original" };
    const original = { name: "original", d1_databases: [db], r2_buckets: [bucket] };
    const extra = { binding: "LOCAL", database_id: "local-id" };
    write(upstreamDir, config, JSON.stringify(original));
    write(
      repoDir,
      config,
      JSON.stringify({
        ...original,
        d1_databases: [extra, { ...db, database_id: "mine" }],
      }),
    );
    runSync();
    const added = { binding: "NEW", database_name: "new" };
    write(
      upstreamDir,
      config,
      JSON.stringify({
        name: "renamed",
        routes: ["new.example.org/*"],
        d1_databases: [
          added,
          { ...db, database_name: "renamed", database_id: "foreign", migrations_dir: "next" },
        ],
        r2_buckets: [{ ...bucket, bucket_name: "renamed" }],
      }),
    );
    runSync();
    expect(parse(read(repoDir, config))).toEqual({
      ...original,
      d1_databases: [extra, { ...db, database_id: "mine", migrations_dir: "next" }, added],
    });
    expect(runSync()).toContain("Already up to date.");
  });

  it("stops before mirroring on conflict, reports only the path, and allows a resolved retry", () => {
    write(upstreamDir, config, '{"vars":{"setting":"original"}}');
    runSync();
    const baseline = read(repoDir, state);
    const local = '{"vars":{"setting":"private-value"}}';
    write(repoDir, config, local);
    write(upstreamDir, config, '{"vars":{"setting":"next"}}');
    write(repoDir, "removed.ts", "keep");
    write(upstreamDir, "new.ts", "new");
    const summary = path.join(workDir, "summary");
    const output = runSync(1, summary);
    for (const message of [output, read(workDir, "summary")]) {
      expect(message).toContain("vars.setting");
      expect(message).toContain("https://github.com/hjinco/synch/issues/new");
      expect(message).not.toContain("blob/main/");
      expect(message).not.toContain("private-value");
    }
    expect(read(repoDir, state)).toBe(baseline);
    expect(read(repoDir, config)).toBe(local);
    expect(read(repoDir, "removed.ts")).toBe("keep");
    expect(existsSync(path.join(repoDir, "new.ts"))).toBe(false);
    write(repoDir, config, read(upstreamDir, config));
    runSync();
    expect(read(repoDir, "new.ts")).toBe("new");
  });

  it.each([
    ['{"name":', "offset"],
    ['{"name":"a","name":"b"}', "Duplicate key"],
    ['{"d1_databases":[{"binding":"DB"},{"binding":"DB"}]}', "duplicate binding"],
    ['{"r2_buckets":[{"binding":"SYNC_BLOBS"}]}', "missing or renamed"],
    ['{"triggers":{"crons":["custom"]}}', "triggers.crons"],
  ])("rejects an unsafe first merge of %s", (local, problem) => {
    write(repoDir, config, local);
    write(upstreamDir, config, '{"triggers":{"crons":["new"]}}');
    expect(runSync(1)).toContain(problem);
    expect(read(repoDir, config)).toBe(local);
    expect(existsSync(path.join(repoDir, state))).toBe(false);
  });

  it("never recreates a missing deployment config or silently resets broken state", () => {
    rmSync(path.join(repoDir, config));
    expect(runSync(1)).toContain("Missing wrangler.jsonc");
    write(repoDir, config, "{}");
    write(repoDir, state, "{");
    expect(runSync(1)).toContain(state);
    expect(read(repoDir, state)).toBe("{");
  });

  it("requires an explicit mapping when upstream renames a storage binding", () => {
    const original = { binding: "DB", database_name: "default", migrations_dir: "old" };
    const deployed = { ...original, database_name: "mine", database_id: "existing" };
    const renamed = { ...deployed, binding: "RENAMED" };
    write(upstreamDir, config, JSON.stringify({ d1_databases: [original] }));
    write(repoDir, config, JSON.stringify({ d1_databases: [deployed] }));
    runSync();
    const baseline = read(repoDir, state);
    write(upstreamDir, "new.ts", "new");
    write(
      upstreamDir,
      config,
      '{"d1_databases":[{"binding":"RENAMED","database_name":"new","migrations_dir":"next"}]}',
    );
    expect(runSync(1)).toContain("missing or renamed d1_databases binding DB");
    for (const candidate of [
      {},
      { d1_databases: [{ ...deployed, binding: "OTHER" }] },
      { d1_databases: [renamed] },
    ]) {
      const local = JSON.stringify(candidate);
      write(repoDir, config, local);
      expect(runSync(1)).toContain("removed d1_databases binding DB and added RENAMED");
      expect(read(repoDir, config)).toBe(local);
      expect(read(repoDir, state)).toBe(baseline);
      expect(existsSync(path.join(repoDir, "new.ts"))).toBe(false);
    }
    // Acknowledge the rename while retaining the old defaults for the three-way merge.
    write(repoDir, config, JSON.stringify({ d1_databases: [renamed] }));
    write(
      repoDir,
      state,
      JSON.stringify({
        upstreamWrangler: { d1_databases: [{ ...original, binding: "RENAMED" }] },
      }),
    );
    runSync();
    expect(parse(read(repoDir, config))).toEqual({
      d1_databases: [{ ...renamed, migrations_dir: "next" }],
    });
    expect(read(repoDir, state)).not.toContain("existing");
    expect(runSync()).toContain("Already up to date.");
  });

  it("requires confirmation before reusing a local bucket for a new upstream binding", () => {
    const local = '{"r2_buckets":[{"binding":"ARCHIVE","bucket_name":"private-bucket"}]}';
    write(repoDir, config, local);
    runSync();
    const baseline = read(repoDir, state);
    const upstream = { r2_buckets: [{ binding: "ARCHIVE", bucket_name: "default" }] };
    write(upstreamDir, config, JSON.stringify(upstream));
    write(upstreamDir, "new.ts", "new");
    const output = runSync(1);
    expect(output).toContain("ARCHIVE");
    expect(output).not.toContain("private-bucket");
    expect(read(repoDir, config)).toBe(local);
    expect(read(repoDir, state)).toBe(baseline);
    expect(existsSync(path.join(repoDir, "new.ts"))).toBe(false);

    write(
      repoDir,
      state,
      JSON.stringify({ upstreamWrangler: { r2_buckets: [{ binding: "ARCHIVE" }] } }),
    );
    runSync();
    expect(read(repoDir, config)).toBe(local);
    expect(JSON.parse(read(repoDir, state))).toEqual({ upstreamWrangler: upstream });
    expect(runSync()).toContain("Already up to date.");
  });

  it("lets a user acknowledge an upstream deletion while keeping a local override", () => {
    write(upstreamDir, config, '{"vars":{"keep":1,"other":1}}');
    runSync();
    write(repoDir, config, '{"vars":{"keep":2,"other":1}}');
    write(upstreamDir, config, '{"vars":{"other":3}}');
    expect(runSync(1)).toContain("vars.keep");
    write(repoDir, state, '{"upstreamWrangler":{"vars":{"other":1}}}');
    runSync();
    expect(parse(read(repoDir, config))).toEqual({ vars: { keep: 2, other: 3 } });
  });
});
