import { randomBytes } from "@synch/vault-crypto";
import { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { t } from "../../i18n";
import { createEncryptedSetupUri } from "../../setup-uri/codec";
import {
  findButton,
  getCreatedElements,
  getNotices,
  getTextComponents,
  getToggleComponents,
  resetObsidianMocks,
  setRequestUrlMock,
} from "../../test-stubs/obsidian";
import { ExportSetupModal } from "./export-setup-modal";
import { ImportSetupModal, type ImportedSetupResult } from "./import-setup-modal";

const FAST_KDF = { memoryKiB: 8, iterations: 1, parallelism: 1 };

async function flushTasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

describe("Setup URI modals", () => {
  beforeEach(resetObsidianMocks);

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("exports an encrypted Setup URI and renders a local QR code in two clicks", async () => {
    setRequestUrlMock(async () => ({
      status: 200,
      json: { ok: true, service: "synch-api", version: "0.8.2" },
    }));
    const writeText = vi.fn(async () => {});
    vi.stubGlobal("navigator", { clipboard: { writeText } });

    const key = randomBytes(32);
    const modal = new ExportSetupModal(new App(), {
      serverUrl: "https://sync.example.com",
      vaultId: "vault-1",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
    });
    modal.open();
    await flushTasks();

    const copyBtn = findButton(t("setupUri.copyUri"));
    expect(copyBtn?.disabled).toBe(true);

    // Clicking Generate with empty input auto-generates a passphrase, encrypts, and renders QR.
    await findButton(t("setupUri.generate"))?.click();

    expect(getTextComponents()[0]?.value.length).toBeGreaterThanOrEqual(8);
    expect(copyBtn?.disabled).toBe(false);
    expect(
      getCreatedElements().some(
        (el) => el.attributes["aria-label"] === t("setupUri.qrAlt"),
      ),
    ).toBe(true);

    await copyBtn?.click();
    expect(writeText).toHaveBeenCalledTimes(1);
    const copiedUri = (writeText.mock.calls[0] as unknown as [string])[0];
    expect(copiedUri.startsWith("obsidian://synch-setup?v=1&payload=")).toBe(true);
    expect(getNotices()).toContainEqual({ message: t("setupUri.copiedNotice") });
  });

  it("blocks importing when the target server fails /health", async () => {
    setRequestUrlMock(async () => {
      throw new Error("ECONNREFUSED");
    });
    const key = randomBytes(32);
    const uri = await createEncryptedSetupUri({
      serverUrl: "https://unreachable.example.com",
      vaultId: "vault-1",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
      transferPassphrase: "valid-transfer-pass",
      kdfOverrides: FAST_KDF,
    });

    const onComplete = vi.fn(async () => {});
    const modal = new ImportSetupModal(new App(), {
      currentApiBaseUrl: "https://unreachable.example.com",
      initialInput: uri,
      onComplete,
    });
    modal.open();
    await flushTasks();

    await getTextComponents()[0]?.change("valid-transfer-pass");
    const submitBtn = findButton(t("setupUri.importSubmit"));
    expect(submitBtn?.disabled).toBe(true);
    expect(
      getCreatedElements().some((el) => el.text.includes("https://unreachable.example.com/health")),
    ).toBe(true);
    expect(onComplete).not.toHaveBeenCalled();
  });

  it("requires overwrite confirmation when target server differs and rejects wrong passphrase without saving", async () => {
    setRequestUrlMock(async () => ({
      status: 200,
      json: { ok: true, service: "synch-api", version: "0.8.2" },
    }));
    const key = randomBytes(32);
    const uri = await createEncryptedSetupUri({
      serverUrl: "https://sync.example.com",
      vaultId: "vault-1",
      vaultName: "Personal Notes",
      remoteVaultKey: key,
      transferPassphrase: "valid-import-pass",
      kdfOverrides: FAST_KDF,
    });

    let completed: ImportedSetupResult | null = null;
    const onComplete = vi.fn(async (result: ImportedSetupResult) => {
      completed = result;
    });

    const modal = new ImportSetupModal(new App(), {
      currentApiBaseUrl: "https://api.synch.run",
      initialInput: uri,
      onComplete,
    });
    modal.open();
    await flushTasks();

    // Even with a passphrase, submit stays disabled until overwrite toggle is confirmed.
    await getTextComponents()[0]?.change("wrong-pass");
    expect(findButton(t("setupUri.importSubmit"))?.disabled).toBe(true);

    await getToggleComponents()[0]?.change(true);
    expect(findButton(t("setupUri.importSubmit"))?.disabled).toBe(false);

    // Wrong passphrase shows inline error and never invokes onComplete.
    await findButton(t("setupUri.importSubmit"))?.click();
    expect(onComplete).not.toHaveBeenCalled();
    expect(
      getCreatedElements().some((el) => el.text.includes("Incorrect transfer passphrase")),
    ).toBe(true);

    // Correct passphrase succeeds and passes unwrapped key to onComplete.
    await getTextComponents()[0]?.change("valid-import-pass");
    await findButton(t("setupUri.importSubmit"))?.click();
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(completed).not.toBeNull();
    expect(completed!.serverUrl).toBe("https://sync.example.com");
    expect(completed!.vaultId).toBe("vault-1");
    expect(Array.from(completed!.remoteVaultKey)).toEqual(Array.from(key));
  });
});
