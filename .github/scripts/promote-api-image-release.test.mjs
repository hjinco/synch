import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { apiRelease, releaseVersion } from "./promote-api-image-release.mjs";

const image = "ghcr.io/hjinco/synch-api";
const digest = `sha256:${"a".repeat(64)}`;
const day = new Date("2026-12-14T08:59:59+09:00");
const tomorrow = new Date("2026-12-14T00:00:00Z");

void test("UTC date, numeric suffixes, plugin tags and retries across midnight", () => {
	const old = "a".repeat(40);
	const revision = "b".repeat(40);
	const refs = ["0.6.0", "api-2026.12.13", "api-2026.12.13.10", "api-2026.12.13.9", "api-2026.12.13.rc"].map(
		(tag) => `${old}\trefs/tags/${tag}`,
	).join("\n");
	assert.equal(releaseVersion(refs, revision, day).version, "2026.12.13.11");
	assert.equal(releaseVersion(refs, revision, tomorrow).version, "2026.12.14");
	assert.equal(releaseVersion(`${refs}\n${revision}\trefs/tags/api-2026.12.13.11`, revision, tomorrow).version, "2026.12.13.11");
});

function fixture(t, { rejectBranch = false } = {}) {
	const cwd = mkdtempSync(path.join(tmpdir(), "synch-calver-"));
	t.after(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git("init", "--quiet");
	git("remote", "add", "origin", ".");
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "release");
	const revision = git("rev-parse", "HEAD");
	const tags = new Map();
	const writes = [];
	const registry = { latestRevision: revision };
	const run = (name, args, options) => {
		if (name === "git") {
			if (args.at(-1)?.endsWith(":refs/heads/api-latest")) {
				assert.ok(tags.has(`${image}:latest`));
				if (rejectBranch) {
					rejectBranch = false;
					return { status: 1, stderr: "branch push rejected" };
				}
			}
			return spawnSync(name, args, { ...options, cwd });
		}
		assert.equal(name, "docker");
		if (args[2] === "inspect") {
			const value = tags.get(args[3]);
			if (value instanceof Error) return { status: 1, stderr: value.message };
			if (!value) return { status: 1, stderr: `ERROR: ${args[3]}: not found` };
			const sha = args[3] === `${image}:latest` ? registry.latestRevision : revision;
			return { status: 0, stdout: JSON.stringify({ digest: value, annotations: { "org.opencontainers.image.revision": sha } }) };
		}
		assert.deepEqual(args, ["buildx", "imagetools", "create", "--tag", args[4], `${image}@${digest}`]);
		writes.push(args[4]);
		tags.set(args[4], digest);
		return { status: 0, stdout: "" };
	};
	return { git, revision, tags, writes, registry, release: apiRelease({ image, revision, run }) };
}

void test("publishes matching lightweight Git and Docker tags, reusing the index on retry", (t) => {
	const { git, revision, tags, writes, release } = fixture(t);
	git("tag", "api-2026.12.13", git("rev-parse", "HEAD^{tree}"));
	const version = "2026.12.13.1";
	assert.deepEqual(release.prepare(day), { version, digest: null });
	tags.set(`${image}:sha-${revision}`, digest);
	assert.equal(release.publish(version, digest), "promoted");
	assert.equal(git("rev-parse", `refs/tags/api-${version}`), revision);
	assert.equal(git("rev-parse", "refs/heads/api-latest"), revision);
	assert.deepEqual(writes, [`${image}:${version}`, `${image}:latest`]);
	assert.deepEqual(release.prepare(tomorrow), { version, digest });
	release.publish(version, digest);
	assert.equal(writes.filter((tag) => tag.endsWith(version)).length, 1);
});

void test("resumes after Git push but refuses a lost commit image or a conflicting date tag", (t) => {
	const { git, revision, tags, writes, release } = fixture(t);
	const version = "2026.12.13";
	git("tag", `api-${version}`);
	assert.throws(() => release.prepare(tomorrow), /Missing commit image/);
	tags.set(`${image}:sha-${revision}`, digest);
	assert.deepEqual(release.prepare(tomorrow), { version, digest });
	tags.set(`${image}:${version}`, `sha256:${"b".repeat(64)}`);
	assert.throws(() => release.publish(version, digest), /Refusing to overwrite/);
	assert.deepEqual(writes, []);
	tags.delete(`${image}:${version}`);
	release.publish(version, digest);
	assert.deepEqual(writes, [`${image}:${version}`, `${image}:latest`]);
});

void test("registry failures and Git tag races never overwrite a version", (t) => {
	const { git, revision, tags, writes, release } = fixture(t);
	tags.set(`${image}:sha-${revision}`, new Error("403 Forbidden"));
	assert.throws(() => release.prepare(day), /403 Forbidden/);
	git("tag", "api-2026.12.13", "HEAD^{tree}");
	assert.throws(() => release.publish("2026.12.13", digest), /git failed/);
	assert.deepEqual(writes, []);
});

void test("a failed digest read cannot trigger a rebuild or overwrite a release", (t) => {
	const { git, revision, tags, writes, release } = fixture(t);
	const version = "2026.12.13";
	const error = new Error(`ERROR: httpReadSeeker: failed open: content at https://ghcr.io/v2/hjinco/synch-api/manifests/${digest} not found: not found`);
	tags.set(`${image}:sha-${revision}`, error);
	assert.throws(() => release.prepare(day), /failed open/);
	tags.set(`${image}:${version}`, error);
	assert.throws(() => release.publish(version, digest), /failed open/);
	assert.equal(git("tag", "--list"), "");
	assert.deepEqual(writes, []);
});

void test("retries the Cloudflare branch push after Docker promotion", (t) => {
	const { git, revision, release } = fixture(t, { rejectBranch: true });
	assert.throws(() => release.publish("2026.12.13", digest), /branch push rejected/);
	assert.equal(git("branch", "--list", "api-latest"), "");
	assert.equal(release.publish("2026.12.13", digest), "promoted");
	assert.equal(git("rev-parse", "refs/heads/api-latest"), revision);
});

void test("an older retry cannot publish a stale Cloudflare branch", (t) => {
	const { git, tags, registry, release } = fixture(t);
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "newer");
	registry.latestRevision = git("rev-parse", "HEAD");
	tags.set(`${image}:latest`, digest);
	assert.equal(release.publish("2026.12.13", digest), "kept-newer");
	assert.equal(git("branch", "--list", "api-latest"), "");
});
