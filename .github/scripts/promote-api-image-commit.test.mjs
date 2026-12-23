import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { nextVersion, prepareCommit } from "./promote-api-image-commit.mjs";

const day = new Date("2026-12-14T08:59:59+09:00");
const tomorrow = new Date("2026-12-14T00:00:00Z");

test("UTC dates, numeric suffixes, unpublished versions and unrelated tags", () => {
  const tags = [
    "0.6.0",
    "api-2026.12.13",
    "api-2026.12.13.10",
    "api-2026.12.13.9",
    "api-2026.12.13.rc",
  ];
  assert.equal(nextVersion(tags, "dev", day), "2026.12.13.11");
  assert.equal(nextVersion(tags, "2026.12.13.11", day), "2026.12.13.12");
  assert.equal(nextVersion(tags, "2026.12.13.11", tomorrow), "2026.12.14");
});

test("updates only the metadata version on main, reuses the release on retry and rejects stale dispatches", () => {
  const cwd = mkdtempSync(path.join(tmpdir(), "synch-release-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  git("init", "--quiet", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("remote", "add", "origin", ".");
  mkdirSync(path.join(cwd, "apps/api"), { recursive: true });
  writeFileSync(
    path.join(cwd, "apps/api/metadata.json"),
    JSON.stringify({ version: "dev", extra: { keep: true } }),
  );
  git("add", "apps/api/metadata.json");
  git("commit", "-m", "initial");
  const source = git("rev-parse", "HEAD");
  git("checkout", "-q", "--detach");
  const release = prepareCommit(cwd, source, day);
  assert.equal(git("rev-parse", "main"), release);
  assert.deepEqual(JSON.parse(git("show", "main:apps/api/metadata.json")), {
    version: "2026.12.13",
    extra: { keep: true },
  });
  assert.equal(git("tag", "-l"), "");
  assert.equal(git("branch", "--list", "api-latest"), "");
  assert.equal(prepareCommit(cwd, release, tomorrow), release);
  git("checkout", "-q", "--detach", source);
  assert.equal(prepareCommit(cwd, source, tomorrow), release);
  git("tag", "api-2026.12.12", source);
  git("checkout", "-q", "main");
  git("commit", "--allow-empty", "-m", "next change");
  assert.throws(() => prepareCommit(cwd, source, day), /main moved/);
  git("checkout", "-q", "--detach");
  prepareCommit(cwd, git("rev-parse", "HEAD"), day);
  assert.equal(JSON.parse(git("show", "main:apps/api/metadata.json")).version, "2026.12.13.1");
});
