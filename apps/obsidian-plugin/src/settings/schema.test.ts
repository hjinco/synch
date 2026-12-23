import {
  DEFAULT_SYNC_FILE_RULES,
  DEFAULT_VAULT_CONFIG_SYNC_RULES,
} from "@synch/sync-runtime/rules";
import { describe, expect, it } from "bun:test";

import { normalizeSynchPluginSettings } from "./schema";

describe("normalizeSynchPluginSettings", () => {
  const defaultApiBaseUrl = "https://api.synch.test";

  function normalize(overrides: Record<string, unknown>) {
    return normalizeSynchPluginSettings(
      { fileRules: DEFAULT_SYNC_FILE_RULES, ...overrides },
      defaultApiBaseUrl,
    );
  }

  it.each([undefined, null, "invalid", true, {}, "conflict-copy"])(
    "defaults missing or invalid conflict policies to preserving copies: %j",
    (conflictPolicy) => {
      expect(normalizeSynchPluginSettings({ conflictPolicy }).conflictPolicy).toBe("conflict-copy");
    },
  );

  it("restores the explicit remote conflict policy", () => {
    expect(normalizeSynchPluginSettings({ conflictPolicy: "prefer-remote" }).conflictPolicy).toBe(
      "prefer-remote",
    );
    expect(normalizeSynchPluginSettings(null).conflictPolicy).toBe("conflict-copy");
  });

  it("defaults the API base URL when existing settings do not include it", () => {
    const settings = normalize({});

    expect(settings.apiBaseUrl).toBe(defaultApiBaseUrl);
    expect(settings.syncEnabled).toBe(true);
    expect(settings.syncIntervalMs).toBe(0);
    expect(settings.vaultConfigSync).toEqual(DEFAULT_VAULT_CONFIG_SYNC_RULES);
  });

  it("trims whitespace and trailing slashes from the API base URL", () => {
    expect(normalize({ apiBaseUrl: " https://api.synch.test/// " }).apiBaseUrl).toBe(
      "https://api.synch.test",
    );
  });

  it("defaults invalid and non-http API base URLs", () => {
    expect(normalize({ apiBaseUrl: "not-a-url" }).apiBaseUrl).toBe(defaultApiBaseUrl);

    expect(normalize({ apiBaseUrl: "ftp://api.synch.test" }).apiBaseUrl).toBe(defaultApiBaseUrl);
  });

  it("defaults API base URLs with query strings or fragments", () => {
    expect(normalize({ apiBaseUrl: "https://api.synch.test?env=dev" }).apiBaseUrl).toBe(
      defaultApiBaseUrl,
    );

    expect(normalize({ apiBaseUrl: "https://api.synch.test#dev" }).apiBaseUrl).toBe(
      defaultApiBaseUrl,
    );
  });

  it("normalizes the persisted sync enabled flag", () => {
    expect(normalize({ apiBaseUrl: defaultApiBaseUrl, syncEnabled: false }).syncEnabled).toBe(
      false,
    );

    expect(normalize({ apiBaseUrl: defaultApiBaseUrl, syncEnabled: "false" }).syncEnabled).toBe(
      true,
    );
  });

  it("defaults pendingInitialSync to false for upgraded vaults and preserves persisted boolean values", () => {
    expect(normalize({}).pendingInitialSync).toBe(false);
    expect(normalize({ pendingInitialSync: true }).pendingInitialSync).toBe(true);
    expect(normalize({ pendingInitialSync: "true" }).pendingInitialSync).toBe(false);
  });

  it("normalizes vault configuration sync settings", () => {
    expect(
      normalize({
        apiBaseUrl: defaultApiBaseUrl,
        vaultConfigSync: {
          enabled: true,
          configDir: ".obsidian-mobile",
          communityPluginFiles: true,
        },
      }).vaultConfigSync,
    ).toEqual({ ...DEFAULT_VAULT_CONFIG_SYNC_RULES, enabled: true, communityPluginFiles: true });
  });

  it("accepts supported sync intervals and defaults invalid values to realtime", () => {
    for (const [syncIntervalMs, expected] of [
      [180_000, 180_000],
      [30 * 60_000, 30 * 60_000],
      [42_000, 0],
    ]) {
      expect(
        normalizeSynchPluginSettings({ syncIntervalMs }, defaultApiBaseUrl).syncIntervalMs,
      ).toBe(expected);
    }
  });

  it("defaults missing excludedPatterns for legacy settings", () => {
    const legacy = normalizeSynchPluginSettings(
      {
        fileRules: {
          includeImages: true,
          includeAudio: false,
          includeVideos: false,
          includePdf: true,
          includeOtherFiles: false,
          excludedFolders: ["Archive"],
          includedHiddenFolders: [],
        },
      },
      defaultApiBaseUrl,
    );

    expect(legacy.fileRules.excludedPatterns).toEqual([]);
    expect(legacy.fileRules.excludedFolders).toEqual(["Archive"]);
  });

  it("preserves valid excludedPatterns and rejects invalid patterns", () => {
    const valid = normalizeSynchPluginSettings(
      {
        fileRules: {
          ...DEFAULT_SYNC_FILE_RULES,
          excludedPatterns: [" *.tmp ", "exports/**/", "*.tmp", ""],
        },
      },
      defaultApiBaseUrl,
    );

    expect(valid.fileRules.excludedPatterns).toEqual(["*.tmp", "exports/**"]);
  });
});
