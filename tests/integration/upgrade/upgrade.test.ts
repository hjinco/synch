import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, expect, it, onTestFinished } from "bun:test";
import { createVault, signUp, type TestVault } from "@synch/sync-testkit/account";
import { Device } from "../../harness/device";
import images from "./images.json";
import { deployment } from "./server";

const source = process.env.SYNC_UPGRADE_FROM_IMAGE ?? "ghcr.io/hjinco/synch-api:latest";
const target = process.env.SYNC_UPGRADE_TO_IMAGE ?? `synch-api:test-${randomUUID()}`;
const matrix = process.env.SYNC_UPGRADE_MATRIX === "1";

// CI and callers with a prepared image control exactly which build is tested.
// Local runs use a private tag so they cannot replace another checkout's build.
if (!process.env.SYNC_UPGRADE_TO_IMAGE) {
  let built = false;
  beforeAll(() => {
    const needed = matrix ? [...Object.values(images.node), images.seaweedfs] : [];
    if (!process.env.SYNC_UPGRADE_FROM_IMAGE) needed.push(source);
    for (const image of needed) {
      try {
        execFileSync("docker", ["image", "inspect", image], { stdio: "ignore" });
      } catch {
        execFileSync("docker", ["pull", image], { stdio: "inherit" });
      }
    }
    execFileSync("docker", ["build", "-f", "apps/api/Dockerfile", "-t", target, "."], {
      cwd: new URL("../../../", import.meta.url),
      stdio: "inherit",
    });
    built = true;
  }, 600_000);
  afterAll(() => {
    if (built) execFileSync("docker", ["image", "rm", target], { stdio: "inherit" });
  });
}
const note = "Notes/upgrade.md";
const picture = "Attachments/image.png";
const original = "A note written before the upgrade.\n";
const edited = original + "An edit from the new device.\n";

async function verifyUpgrade(
  from: string,
  storage: "disk" | "s3",
  sourceStop: "stop" | "kill" = "stop",
) {
  const { baseUrl, withServer } = await deployment(storage);
  const attachment = randomBytes(1024 * 1024 + 17);

  async function connect(name: string, vault: TestVault, key: Uint8Array) {
    const device = new Device(name, baseUrl, vault, key);
    onTestFinished(() => device.close());
    await device.initialize(vault);
    await device.connect();
    return device;
  }

  async function verifyFiles(device: Device, text: string) {
    await device.sync();
    expect(await device.vault.readText(note)).toBe(text);
    expect(attachment.equals(await device.vault.readBytes(picture))).toBe(true);
    expect(await device.runtime.hasPendingMutations()).toBe(false);
  }

  const { remote, first, entryId, versionId } = await withServer(
    from,
    async () => {
      const remote = await createVault(baseUrl, await signUp(baseUrl));
      const first = await connect("original device", remote, remote.key);
      // The first edit of an existing file captures the automatic history snapshot.
      await first.write(note, "Draft\n");
      await first.sync();
      await first.write(note, original);
      await first.write(picture, attachment);
      await verifyFiles(first, original);
      const entryId = await first.runtime.getEntryIdForPath(note);
      expect(entryId).toBeTruthy();
      const history = await first.runtime.listEntryVersionsForPath(note, null, 10);
      const versionId = history?.versions[0]?.versionId;
      expect(versionId).toBeTruthy();
      await first.disconnect();
      return { id: remote.id, remote, first, entryId, versionId };
    },
    sourceStop,
  );

  await withServer(
    target,
    async () => {
      // The Docker executable must still serve files from the packaged public directory.
      const signIn = await fetch(`${baseUrl}/signin`);
      expect(signIn.status).toBe(200);
      expect(signIn.headers.get("content-type")).toMatch(/^text\/html/);
      expect(await signIn.text()).toContain("<script");
      const icon = await fetch(`${baseUrl}/favicon.ico`);
      expect(icon.status).toBe(200);
      expect((await icon.arrayBuffer()).byteLength).toBeGreaterThan(0);

      // Bootstrap and issue new sync tokens using the old account session.
      const second = await connect("new device", remote, await remote.unlock());
      await verifyFiles(second, original);
      expect(await second.runtime.getEntryIdForPath(note)).toBe(entryId);
      await second.write(note, edited);
      await verifyFiles(second, edited);
      await second.disconnect();
      await first.connect();
      await verifyFiles(first, edited);
      await first.disconnect();
      return remote;
    },
    "kill",
  );

  await withServer(target, async () => {
    const recovered = await connect("after restart", remote, await remote.unlock());
    await verifyFiles(recovered, edited);
    const page = await recovered.runtime.listEntryVersionsForPath(note, null, 10);
    const previous = page?.versions.find((version) => version.versionId === versionId);
    expect(previous).toBeDefined();
    expect(await recovered.runtime.previewEntryVersionForPath(note, previous!)).toMatchObject({
      status: "text",
      text: original,
    });
    await recovered.disconnect();
    return remote;
  });
}

it("upgrades the selected API image and recovers encrypted sync after a crash", async () => {
  await verifyUpgrade(source, "disk");
});

if (matrix) {
  for (const [version, image] of Object.entries(images.node)) {
    const stop = version === "2026.12.20" ? "kill" : "stop";
    it(`upgrades Node ${version} with the original disk volume after docker ${stop}`, () =>
      verifyUpgrade(image, "disk", stop));
  }
  it("upgrades Node 2026.12.20 with the original S3 bucket", () =>
    verifyUpgrade(images.node["2026.12.20"], "s3"));
}
