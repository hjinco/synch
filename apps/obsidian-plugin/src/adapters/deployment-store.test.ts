import { expect, it } from "bun:test";
import Dexie from "dexie/dist/dexie.mjs";
import { confirmDeployment, readDeployment } from "./deployment-store";
import { clearDexieSyncStore, createDexieSyncStore } from "./dexie-store";
import { createPlugin } from "./__tests__/dexie-store";

it("keeps a server cutover across vault removal and equivalent URLs", async () => {
  const plugin = createPlugin();
  const store = await createDexieSyncStore(plugin);
  const base = "https://sync.example.org/team";
  expect(await readDeployment(base)).toBe("unknown");
  expect(await confirmDeployment(base, "v2")).toBe("v2");
  expect(await readDeployment(base)).toBe("v2");
  expect(await confirmDeployment("https://SYNC.example.org:443/team///", "v3")).toBe("v3");
  await store.close();
  await clearDexieSyncStore(plugin);
  expect(await readDeployment(base)).toBe("v3");
  expect(await confirmDeployment(base, "v2")).toBe("v3");
  for (const other of [
    base + "/other",
    base + "2",
    "http://sync.example.org/team",
    "https://sync.example.org:8443/team",
  ]) {
    expect(await confirmDeployment(other, "v2")).toBe("v2");
  }
});

it("merges concurrent confirmations and rejects corrupt records", async () => {
  const base = "https://concurrent.example.org";
  await Promise.all([
    confirmDeployment(base, "v2"),
    confirmDeployment(base, "v3"),
    confirmDeployment(base, "v2"),
  ]);
  expect(await confirmDeployment(base, "v2")).toBe("v3");
  const db = new Dexie("synch:deployments:v1");
  try {
    await db.open();
    await db.table("deployments").put({ server: base, protocol: "invalid" });
  } finally {
    db.close();
  }
  await expect(readDeployment(base)).rejects.toThrow("Invalid sync deployment record");
  await expect(confirmDeployment(base, "v2")).rejects.toThrow("Invalid sync deployment record");
});

it("does not persist credentials, query strings or fragments as deployment keys", async () => {
  for (const base of [
    "https://user@example.org",
    "https://example.org/?token=x",
    "https://example.org/#x",
  ]) {
    await expect(confirmDeployment(base, "v3")).rejects.toThrow("Invalid deployment URL");
  }
});
