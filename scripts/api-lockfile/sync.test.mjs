import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readWantedLockfile, writeWantedLockfile } from "@pnpm/lockfile.fs";
import { syncApiLockfile } from "./sync.mjs";

function fixture(t) {
	const root = mkdtempSync(join(tmpdir(), "api-lockfile-test-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const api = join(root, "apps/api");
	mkdirSync(api, { recursive: true });
	const manifest = { dependencies: { lib: "^1" }, devDependencies: { tool: "1.0.0" } };
	writeFileSync(join(api, "package.json"), JSON.stringify(manifest));
	const snapshot = { resolution: { integrity: "sha512-test" } };
	const lock = {
		lockfileVersion: "9.0",
		importers: {
			".": {
				specifiers: { lib: "^1", binary: "1.0.0" },
				dependencies: { lib: "1.0.0(peer@2.0.0)", binary: "1.0.0" },
			},
			"apps/api": {
				specifiers: { ...manifest.dependencies, ...manifest.devDependencies },
				dependencies: { lib: "1.0.0(peer@1.0.0)" },
				devDependencies: manifest.devDependencies,
			},
		},
		packages: {
			"lib@1.0.0(peer@1.0.0)": { ...snapshot, dependencies: { peer: "1.0.0" } },
			"lib@1.0.0(peer@2.0.0)": { ...snapshot, dependencies: { peer: "2.0.0" } },
			"peer@1.0.0": snapshot,
			"peer@2.0.0": snapshot,
			"tool@1.0.0": { ...snapshot, optionalDependencies: { binary: "1.0.0" } },
			"binary@1.0.0": { ...snapshot, os: ["linux"] },
		},
	};
	return { root, api, lock, output: join(api, "pnpm-lock.yaml") };
}

void test("keeps the API peer variant, dev tools and optional binaries across root changes", async (t) => {
	const { root, api, lock, output } = fixture(t);
	await writeWantedLockfile(root, lock);
	await syncApiLockfile(root);
	const result = await readWantedLockfile(api, { ignoreIncompatible: false });
	assert.deepEqual(Object.keys(result.importers), ["."]);
	assert.deepEqual(Object.keys(result.packages).sort(), [
		"binary@1.0.0", "lib@1.0.0(peer@1.0.0)", "peer@1.0.0", "tool@1.0.0",
	]);
	assert.deepEqual(result.packages["binary@1.0.0"].os, ["linux"]);
	assert.equal(result.packages["binary@1.0.0"].optional, true);

	const before = readFileSync(output);
	lock.overrides = { "root-tool": "2.0.0" };
	delete lock.importers["."];
	delete lock.packages["lib@1.0.0(peer@2.0.0)"];
	delete lock.packages["peer@2.0.0"];
	await writeWantedLockfile(root, lock);
	await syncApiLockfile(root, true);
	await syncApiLockfile(root);
	assert.deepEqual(readFileSync(output), before);
});

void test("auto-installed peers use dependencies unless explicitly declared elsewhere", async (t) => {
	const { root, api, lock } = fixture(t);
	const path = join(api, "package.json");
	const manifest = JSON.parse(readFileSync(path, "utf8"));
	await writeWantedLockfile(root, lock);
	await syncApiLockfile(root);

	manifest.peerDependencies = { peer: "^1", tool: ">=1" };
	writeFileSync(path, JSON.stringify(manifest));
	await assert.rejects(syncApiLockfile(root, true), /Run pnpm install/);

	const importer = lock.importers["apps/api"];
	importer.specifiers.peer = "^1";
	importer.dependencies.peer = "1.0.0";
	await writeWantedLockfile(root, lock);
	await syncApiLockfile(root);
	await syncApiLockfile(root, true);

	manifest.peerDependencies.peer = "^2";
	writeFileSync(path, JSON.stringify(manifest));
	await assert.rejects(syncApiLockfile(root), /Run pnpm install/);
});

void test("check detects a changed transitive resolution without rewriting the file", async (t) => {
	const { root, lock, output } = fixture(t);
	await writeWantedLockfile(root, lock);
	await syncApiLockfile(root);
	const before = readFileSync(output);
	lock.packages["binary@1.0.0"].resolution = { integrity: "sha512-changed" };
	await writeWantedLockfile(root, lock);
	await assert.rejects(syncApiLockfile(root, true), /out of date/);
	assert.deepEqual(readFileSync(output), before);
});

void test("rejects a missing transitive snapshot and a stale API manifest", async (t) => {
	const { root, api, lock } = fixture(t);
	delete lock.packages["binary@1.0.0"];
	await writeWantedLockfile(root, lock);
	await assert.rejects(syncApiLockfile(root), /binary@1.0.0/);
	writeFileSync(join(api, "package.json"), "{}");
	await assert.rejects(syncApiLockfile(root), /Run pnpm install/);
});
