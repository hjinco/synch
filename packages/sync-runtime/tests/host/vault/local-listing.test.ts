import { expect, it } from "bun:test";
import { listing } from "../../../src/host/local";
import type { SyncVaultFile, SyncVaultScanner } from "../../../src/host/vault-ports";
import { createTestContentRuntime } from "../../support/fixtures/content-runtime";

function vaultFile(path: string, content: string): SyncVaultFile {
  const bytes = new TextEncoder().encode(content);
  return {
    path,
    mtime: 10,
    size: bytes.byteLength,
    readBytes: async () => bytes,
  };
}

it("runs scanner.listFiles() and configFiles() concurrently and preserves ScanIO handle mapping", async () => {
  const order: string[] = [];
  let releaseVault!: () => void;
  let releaseConfig!: () => void;
  const vaultGate = new Promise<void>((resolve) => {
    releaseVault = resolve;
  });
  const configGate = new Promise<void>((resolve) => {
    releaseConfig = resolve;
  });

  const scanner: SyncVaultScanner = {
    async listFiles() {
      order.push("vault:start");
      await vaultGate;
      order.push("vault:end");
      return [vaultFile("note.md", "hello")];
    },
  };

  const configFiles = async (): Promise<SyncVaultFile[]> => {
    order.push("config:start");
    await configGate;
    order.push("config:end");
    return [vaultFile(".obsidian/app.json", "{}")];
  };

  const listPromise = listing(
    { scanner, contentRuntime: createTestContentRuntime() },
    configFiles,
  ).list();

  // Both listings must start before either resolves
  await Promise.resolve();
  expect(order).toEqual(["vault:start", "config:start"]);

  releaseConfig();
  releaseVault();

  const io = await listPromise;
  expect(io.fileCount(false)).toBe(1);
  expect(io.fileCount(true)).toBe(1);

  const [listedVault] = await io.files(false, 0, 10);
  const [listedConfig] = await io.files(true, 0, 10);
  expect(listedVault?.path).toBe("note.md");
  expect(listedConfig?.path).toBe(".obsidian/app.json");
  expect(listedVault?.handle).toBe(0);
  expect(listedConfig?.handle).toBe(1);

  const vaultHash = await io.hashListed(listedVault.handle);
  const configHash = await io.hashListed(listedConfig.handle);
  expect(vaultHash).not.toBe(configHash);
});
