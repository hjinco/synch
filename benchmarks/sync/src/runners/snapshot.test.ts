import { expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scenarios } from "../planning/profiles";
import { Snapshot } from "./snapshot";

const seed = { vaultId: "vault-1", targetCursor: 123, fingerprint: "a".repeat(64) };

it("never publishes an interrupted copy and scopes successful seeds to the server, checkout and dataset", async () => {
  const directory = await mkdtemp(join(tmpdir(), "synch-snapshot-test-"));
  try {
    const base = join(directory, "base");
    const image = new Snapshot(base, "self-host", scenarios[3]);
    expect(await image.load()).toBeUndefined();
    await expect(
      image.publish(
        {
          async snapshot(state) {
            await mkdir(state);
            await writeFile(join(state, "partial"), "incomplete");
            throw new Error("aborted");
          },
        },
        seed,
      ),
    ).rejects.toThrow("aborted");
    expect(await readdir(base)).toEqual([]);
    const runtime = { ...seed, cookie: "temporary", key: [0] };
    await image.publish({ snapshot: (state) => mkdir(state) }, runtime);
    expect(await image.load()).toEqual(seed);
    expect(await new Snapshot(base, "self-host", scenarios[4]).load()).toEqual(seed);
    for (const different of [
      new Snapshot(base, "cloudflare", scenarios[3]),
      new Snapshot(base, "self-host", scenarios[0]),
      new Snapshot(join(directory, "candidate"), "self-host", scenarios[3]),
    ])
      expect(await different.load()).toBeUndefined();
    for (const invalid of [
      null,
      {},
      { ...seed, vaultId: "../test" },
      { ...seed, targetCursor: 0 },
      { ...seed, fingerprint: "bad" },
    ]) {
      await writeFile(join(image.directory, "manifest.json"), JSON.stringify(invalid));
      await expect(image.load()).rejects.toThrow("Invalid benchmark snapshot");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
