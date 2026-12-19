import { TFile } from "obsidian";
import { describe, expect, it, vi } from "bun:test";
import { createTestPlugin } from "../test-support/test-plugin";
import { clearLocalVaultId, getOrCreateLocalVaultId } from "./dexie-store/local-vault";
import { VaultEventReadiness } from "./startup-vault-changes";

describe("startup vault changes", () => {
  it("retries only the unacknowledged head after a restart", async () => {
    const plugin = createTestPlugin();
    getOrCreateLocalVaultId(plugin);
    const file = Object.assign(new TFile(), { path: "notes.md" });
    const changes = new VaultEventReadiness(plugin);
    const first = { operation: "delete", path: "first.md" } as const;
    const second = { operation: "delete", path: "second.md" } as const;
    changes.capture(first, file);
    changes.capture(second, file);
    const interrupted = new AbortController();
    changes.registerReplay(async (change) => {
      if (change.path === second.path) interrupted.abort();
    });
    await changes.activate(interrupted.signal);
    const next = new VaultEventReadiness(plugin);
    const replay = vi.fn().mockResolvedValue(undefined);
    next.registerReplay(replay);
    await next.activate(new AbortController().signal);
    expect(replay).toHaveBeenCalledExactlyOnceWith(second, null, expect.any(AbortSignal));
  });

  it("does not replay an old journal after the local vault ID changes", async () => {
    const plugin = createTestPlugin();
    getOrCreateLocalVaultId(plugin);
    const changes = new VaultEventReadiness(plugin);
    changes.capture({ operation: "delete", path: "same-name.md" }, new TFile());
    clearLocalVaultId(plugin);
    getOrCreateLocalVaultId(plugin);
    const next = new VaultEventReadiness(plugin);
    const replay = vi.fn().mockResolvedValue(undefined);
    next.registerReplay(replay);
    await next.activate(new AbortController().signal);
    expect(replay).not.toHaveBeenCalled();
  });
});
