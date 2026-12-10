import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { CliCredentialsStore } from "../host/secrets";
import { SqliteSyncStore } from "../host/sqlite-store";
import { SyncContentRuntime } from "@synch/sync-runtime/content";
import { CliAppContext } from "./context";
import { getLocalStateByPath } from "@synch/sync-runtime/testing";

let tempDir: string;
beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "synch-context-"));
  vi.stubEnv("SYNCH_API_URL", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

it("restores the login API URL regardless of the vault directory before initializing clients", async () => {
  const credentialsPath = path.join(tempDir, "credentials.json");
  const vaultPath = path.join(tempDir, "vault");
  const credentials = new CliCredentialsStore(credentialsPath);
  await credentials.saveVaultCredential(vaultPath, "vault-1", {
    remoteVaultKey: new Uint8Array(32),
  });
  await credentials.setSessionToken("session-token", "https://login.example");

  const ctx = new CliAppContext({ vaultPath, credentialsPath });
  try {
    expect(ctx.apiBaseUrl).toBe("https://login.example");
    expect(ctx.hasStoredVaultCredential()).toBe(true);
  } finally {
    await ctx.close();
  }

  const otherVault = new CliAppContext({ vaultPath: path.join(tempDir, "other"), credentialsPath });
  try {
    expect(otherVault.apiBaseUrl).toBe("https://login.example");
  } finally {
    await otherVault.close();
  }

  const override = new CliAppContext({ vaultPath, credentialsPath, apiBaseUrl: "https://override.example" });
  try {
    expect(override.apiBaseUrl).toBe("https://override.example");
    expect(override.credentials.getSessionApiBaseUrl()).toBe("https://login.example");
    expect(await override.credentials.createSessionTokenStore(override.apiBaseUrl).read()).toBe("");
  } finally {
    await override.close();
  }
});

it("binds a legacy session URL only after successful verification", async () => {
  const credentialsPath = path.join(tempDir, "credentials.json");
  const credentials = new CliCredentialsStore(credentialsPath);
  await credentials.setSessionToken("legacy-token");
  const ctx = new CliAppContext({ vaultPath: tempDir, credentialsPath, apiBaseUrl: "https://api.example" });
  vi.spyOn(ctx.authManager, "initialize").mockResolvedValue(undefined);
  vi.spyOn(ctx.authManager, "getReadiness").mockReturnValue({ state: "anonymous" });
  try {
    await ctx.initializeAuth();
    expect(ctx.credentials.getSessionApiBaseUrl()).toBeUndefined();
    vi.spyOn(ctx.authManager, "getReadiness").mockReturnValue({ state: "verified", token: "legacy-token" });
    vi.spyOn(ctx.authManager, "getAuthSessionToken").mockReturnValue("legacy-token");
    await ctx.initializeAuth();
    expect(new CliCredentialsStore(credentialsPath).getSessionApiBaseUrl()).toBe("https://api.example");
  } finally {
    await ctx.close();
  }
});

it("reopens SQLite after a failed binding and reuses the successful handle", async () => {
  const ctx = new CliAppContext({
    vaultPath: tempDir,
    credentialsPath: path.join(tempDir, "credentials.json"),
  });
  vi.spyOn(ctx.remoteVaultManager, "getActiveSession").mockReturnValue({
    summary: { vaultId: "vault", vaultName: "vault", activeKeyVersion: 1, bootstrappedAt: null },
    remoteVaultKey: new Uint8Array(32),
  });
  vi.spyOn(ctx.remoteVaultManager, "getRemoteVaultId").mockReturnValue("vault");
  const open = vi.spyOn(SqliteSyncStore, "open");
  const close = vi.spyOn(SqliteSyncStore.prototype, "close");
  vi.spyOn(SqliteSyncStore.prototype, "writeSyncConnection").mockRejectedValueOnce(new Error("write failed"));
  try {
    await expect(ctx.openVaultSession()).rejects.toThrow("write failed");
    expect(ctx.runtime.hasStore()).toBe(false);
    expect(close).toHaveBeenCalledOnce();
    await ctx.openVaultSession();
    const id = await ctx.runtime.readLocalVaultId();
    expect(id).toBeTruthy();
    await ctx.openVaultSession();
    expect(await ctx.runtime.readLocalVaultId()).toBe(id);
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    await ctx.close();
  }
  expect(close).toHaveBeenCalledTimes(2);
});

it("finishes queued local writes before closing the store and disposes the content runtime", async () => {
  const ctx = new CliAppContext({
    vaultPath: tempDir,
    credentialsPath: path.join(tempDir, "credentials.json"),
  });
  const dbPath = path.join(tempDir, "sync.sqlite");
  const store = SqliteSyncStore.open(dbPath);
  await ctx.runtime.attachVault(store, "vault");
  const read = Promise.withResolvers<Uint8Array>();
  const reading = Promise.withResolvers<void>();
  const dispose = vi.spyOn(SyncContentRuntime.prototype, "dispose");
  const closeStore = vi.spyOn(store, "close");
  vi.spyOn(ctx, "getActiveRemoteVaultKey").mockReturnValue(new Uint8Array(32).fill(7));
  const stat = { mtime: 1, size: 4 };
  vi.spyOn(ctx.vaultAdapter, "statFile").mockResolvedValue(stat);
  vi.spyOn(ctx.vaultAdapter, "listFiles").mockResolvedValue([{
    path: "note.md", ...stat,
    readBytes: () => { reading.resolve(); return read.promise; },
  }]);

  const reconcile = ctx.runtime.requestReconcile();
  await reading.promise;
  const closing = Promise.all([ctx.close(), ctx.runtime.dispose()]);
  try {
    expect(closeStore).not.toHaveBeenCalled();
  } finally {
    read.resolve(new TextEncoder().encode("note"));
    await Promise.allSettled([closing, reconcile]);
  }
  await closing;
  expect(closeStore).toHaveBeenCalledTimes(1);
  await expect(reconcile).resolves.toBeUndefined();
  expect(dispose).toHaveBeenCalledTimes(1);

  const reopened = SqliteSyncStore.open(dbPath);
  try {
    expect(await reopened.listDirtyEntries()).toMatchObject([{ op: "upsert" }]);
    expect(await getLocalStateByPath(reopened, "note.md")).toMatchObject({ deleted: false });
  } finally {
    await reopened.close();
  }
});
