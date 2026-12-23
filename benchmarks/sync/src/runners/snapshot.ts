import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { TestServer } from "@synch/sync-testkit/server";
import type { Runtime, Scenario } from "../planning/profiles";

// Only the sequential driver owns this directory, scoped to one run and
// checkout. A new revision, protocol or DB schema always starts from scratch.
// Keep account credentials and unwrapped keys out of the manifest.
interface Seed {
  vaultId: string;
  targetCursor: number;
  fingerprint: string;
}

export class Snapshot {
  readonly directory: string;
  readonly state: string;
  constructor(
    private readonly parent: string,
    runtime: Runtime,
    scenario: Scenario,
  ) {
    this.directory = join(parent, `${runtime}-${scenario.fixture}-v${scenario.version}`);
    this.state = join(this.directory, "state");
  }

  async load(): Promise<Seed | undefined> {
    const raw = await readFile(join(this.directory, "manifest.json"), "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      },
    );
    if (raw === undefined) return;
    const seed = JSON.parse(raw) as Seed;
    if (
      !seed ||
      typeof seed.vaultId !== "string" ||
      !/^[a-zA-Z0-9-]{1,128}$/.test(seed.vaultId) ||
      !Number.isSafeInteger(seed.targetCursor) ||
      seed.targetCursor < 1 ||
      typeof seed.fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(seed.fingerprint)
    ) {
      throw new Error("Invalid benchmark snapshot");
    }
    return seed;
  }

  async publish(server: Pick<TestServer, "snapshot">, seed: Seed) {
    await mkdir(this.parent, { recursive: true });
    const staging = await mkdtemp(join(this.parent, "preparing-"));
    try {
      await server.snapshot(join(staging, "state"));
      const { vaultId, targetCursor, fingerprint } = seed;
      await writeFile(
        join(staging, "manifest.json"),
        JSON.stringify({ vaultId, targetCursor, fingerprint }),
        { mode: 0o600 },
      );
      await rename(staging, this.directory);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}
