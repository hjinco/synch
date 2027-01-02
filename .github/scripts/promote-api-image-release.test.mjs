import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { onTestFinished, test } from "bun:test";
import { apiRelease } from "./promote-api-image-release.mjs";

const workflow = Bun.YAML.parse(readFileSync(new URL("../workflows/api-image.yml", import.meta.url), "utf8"));
const steps = workflow.jobs.publish.steps;
const attestation = steps.find(step => step.uses === "actions/attest@v4").with;
const image = "ghcr.io/hjinco/synch-api";
const digest = `sha256:${"a".repeat(64)}`;
function fixture({ rejectBranch = false } = {}) {
	const cwd = mkdtempSync(path.join(tmpdir(), "synch-calver-"));
	onTestFinished(() => rmSync(cwd, { recursive: true, force: true }));
	const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git("init", "--quiet");
	git("remote", "add", "origin", ".");
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "release");
	const revision = git("rev-parse", "HEAD");
	const tags = new Map();
	const writes = [];
	const registry = { latestRevision: revision, source: revision };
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
		if (name === "gh") {
			assert.deepEqual(args, [
				"attestation", "verify", `oci://${image}@${digest}`, "--repo", "hjinco/synch",
				"--signer-workflow", "hjinco/synch/.github/workflows/api-image.yml",
				"--source-ref", "refs/heads/main", "--deny-self-hosted-runners", "--format", "json",
			]);
			if (!registry.source) return { status: 1, stderr: "no attestations" };
			const predicate = { buildDefinition: { resolvedDependencies: [{
				uri: "git+https://github.com/hjinco/synch@refs/heads/main",
				digest: { gitCommit: registry.source },
			}] } };
			return { status: 0, stdout: JSON.stringify([{ verificationResult: { statement: { predicate } } }]) };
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

test("publishes matching lightweight Git and Docker tags, reusing the index on retry", () => {
	const { git, revision, tags, writes, release } = fixture();
	git("tag", "api-2026.12.13", git("rev-parse", "HEAD^{tree}"));
	const version = "2026.12.13.1";
	assert.deepEqual(release.prepare(version), { version, digest: null });
	tags.set(`${image}:sha-${revision}`, digest);
	assert.equal(release.publish(version, digest), "promoted");
	assert.equal(git("rev-parse", `refs/tags/api-${version}`), revision);
	assert.equal(git("rev-parse", "refs/heads/api-latest"), revision);
	assert.deepEqual(writes, [`${image}:${version}`, `${image}:latest`]);
	assert.deepEqual(release.prepare(version), { version, digest });
	release.publish(version, digest);
	assert.equal(writes.filter((tag) => tag.endsWith(version)).length, 1);
});

test("resumes after Git push but refuses a lost commit image or a conflicting date tag", () => {
	const { git, revision, tags, writes, release } = fixture();
	const version = "2026.12.13";
	git("tag", `api-${version}`);
	assert.throws(() => release.prepare(version), /Missing commit image/);
	tags.set(`${image}:sha-${revision}`, digest);
	assert.deepEqual(release.prepare(version), { version, digest });
	tags.set(`${image}:${version}`, `sha256:${"b".repeat(64)}`);
	assert.throws(() => release.publish(version, digest), /Refusing to overwrite/);
	assert.deepEqual(writes, []);
	tags.delete(`${image}:${version}`);
	release.publish(version, digest);
	assert.deepEqual(writes, [`${image}:${version}`, `${image}:latest`]);
});

test("registry failures and Git tag races never overwrite a version", () => {
	const { git, revision, tags, writes, release } = fixture();
	const version = "2026.12.13";
	tags.set(`${image}:sha-${revision}`, new Error("403 Forbidden"));
	assert.throws(() => release.prepare(version), /403 Forbidden/);
	tags.set(`${image}:sha-${revision}`, digest);
	git("tag", "api-2026.12.13", "HEAD^{tree}");
	assert.throws(() => release.prepare(version), /Conflicting tag/);
	assert.throws(() => release.publish("2026.12.13", digest), /git failed/);
	assert.deepEqual(writes, []);
});

test("a failed digest read cannot trigger a rebuild or overwrite a release", () => {
	const { git, revision, tags, writes, release } = fixture();
	const version = "2026.12.13";
	const error = new Error(`ERROR: httpReadSeeker: failed open: content at https://ghcr.io/v2/hjinco/synch-api/manifests/${digest} not found: not found`);
	tags.set(`${image}:sha-${revision}`, error);
	assert.throws(() => release.prepare(version), /failed open/);
	tags.set(`${image}:${version}`, error);
	assert.throws(() => release.publish(version, digest), /failed open/);
	assert.equal(git("tag", "--list"), "");
	assert.deepEqual(writes, []);
});

test("retries the Cloudflare branch push after Docker promotion", () => {
	const { git, revision, release } = fixture({ rejectBranch: true });
	assert.throws(() => release.publish("2026.12.13", digest), /branch push rejected/);
	assert.equal(git("branch", "--list", "api-latest"), "");
	assert.equal(release.publish("2026.12.13", digest), "promoted");
	assert.equal(git("rev-parse", "refs/heads/api-latest"), revision);
});

test("an older retry cannot publish a stale Cloudflare branch", () => {
	const { git, tags, registry, release } = fixture();
	git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--quiet", "--allow-empty", "-m", "newer");
	registry.latestRevision = git("rev-parse", "HEAD");
	tags.set(`${image}:latest`, digest);
	assert.equal(release.publish("2026.12.13", digest), "kept-newer");
	assert.equal(git("branch", "--list", "api-latest"), "");
});

test("Deploy API dispatches a separate rollout with the release and deployment options", () => {
	const deploy = Bun.YAML.parse(readFileSync(new URL("../workflows/api-deploy.yml", import.meta.url), "utf8"));
	const dispatch = deploy.jobs.release.steps.at(-1);
	assert.equal(dispatch.env.REVISION, "${{ steps.commit.outputs.revision || github.sha }}");
	const result = spawnSync("bash", ["-ec", 'gh() { printf "%s\\n" "$@"; }\n' + dispatch.run], {
		encoding: "utf8",
		env: {
			GITHUB_REPOSITORY: "hjinco/synch", GITHUB_REF_NAME: "main", GITHUB_STEP_SUMMARY: "/dev/null",
			REVISION: "release", MIGRATION_TIMING: "after", SKIP_SYNC_E2E: "false",
		},
	});
	assert.equal(result.status, 0, result.stderr);
	for (const arg of ["api-rollout.yml/dispatches", "ref=main", "inputs[revision]=release",
		"inputs[migration_timing]=after", "inputs[skip_sync_e2e]=false"]) {
		assert.ok(result.stdout.includes(arg), arg);
	}
});

test("rollout rejects a moved ref and uses the dispatch SHA for native provenance", () => {
	const rollout = Bun.YAML.parse(readFileSync(new URL("../workflows/api-rollout.yml", import.meta.url), "utf8"));
	const guard = rollout.jobs.release.steps[0];
	assert.equal(guard.env.EXPECTED, "${{ inputs.revision }}");
	const check = (EXPECTED) => spawnSync("bash", ["-ec", guard.run], { env: { GITHUB_SHA: "release", EXPECTED } }).status;
	assert.equal(check("release"), 0);
	assert.equal(check("later"), 1);
	assert.equal(rollout.jobs["publish-image"].uses, "./.github/workflows/api-image.yml");
	assert.equal(workflow.jobs.publish.env.IMAGE_REVISION, "${{ github.sha }}");
	assert.equal(steps[0].with.ref, "${{ github.sha }}");
	assert.equal(attestation["predicate-type"], undefined);
	assert.equal(attestation.predicate, undefined);
});

test("only verified builds get a reusable commit tag", () => {
	const { git, tags, revision, registry, release, writes } = fixture();
	const version = "2026.12.13";
	const commit = `${image}:sha-${revision}`;
	assert.match(steps.find(step => step.id === "build").with.outputs, /push-by-digest=true/);
	registry.source = null;
	assert.throws(() => release.publish(version, digest), /no attestations/);
	assert.equal(release.prepare(version).digest, null);
	assert.deepEqual(writes, []);
	assert.equal(git("tag", "--list"), "");
	registry.source = revision;
	release.publish(version, digest);
	assert.deepEqual(writes, [commit, `${image}:${version}`, `${image}:latest`]);
	assert.equal(tags.get(commit), digest);
});

test("retry rejects unsigned, wrong-revision and replaced commit images", () => {
	const { git, revision, registry, release, tags, writes } = fixture();
	const version = "2026.12.13";
	const commit = `${image}:sha-${revision}`;
	tags.set(commit, digest);
	const existing = release.prepare(version).digest;
	registry.source = null;
	assert.throws(() => release.publish(version, existing), /no attestations/);
	registry.source = "b".repeat(40);
	assert.throws(() => release.publish(version, existing), /Missing verified provenance/);
	registry.source = revision;
	tags.set(commit, `sha256:${"c".repeat(64)}`);
	assert.throws(() => release.publish(version, existing), /Refusing to overwrite sha-/);
	assert.deepEqual(writes, []);
	assert.equal(git("tag", "--list"), "");
});
