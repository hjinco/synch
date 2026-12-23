import { beforeEach, describe, expect, it, vi } from "bun:test";

import {
  buttonTexts,
  findButton,
  findLatestButton,
  getButtonComponents,
  getCreatedElementTexts,
  getMarkdownRenderCalls,
  getNotices,
  getOpenModals,
  getSettingClasses,
  getSettingDescriptions,
  getSettingNames,
  getToggleComponents,
  resetObsidianMocks,
} from "../../test-stubs/obsidian";
import { t } from "../../i18n";
import type { SynchDeletedFile, SynchVersionPreview } from "../contracts";

import type { SynchSettingsController } from "./controller";

import {
  openSettingsTab,
  openConnectedSettingsTab,
  nextTask,
} from "./__tests__/settings-tab-helpers";

function textPreview(path: string): SynchVersionPreview {
  return { status: "text", path, reason: "before_delete", capturedAt: 1, text: "previous content" };
}

function readyFile(path = "Notes/ready.md"): SynchDeletedFile {
  return { entryId: "entry-ready", path, revision: 3, deletedAt: 1 };
}

function otherFile(): SynchDeletedFile {
  return { entryId: "entry-other", path: "Notes/other.md", revision: 4, deletedAt: 2 };
}

function restoreFiles(files: SynchDeletedFile[]) {
  return Promise.resolve({ restored: files.length, failures: [] });
}

function purgeFiles(files: SynchDeletedFile[]) {
  return Promise.resolve({ purged: files.length, failures: [] });
}

async function clickModalButton(label: string) {
  await findButton(label)?.click();
  await nextTask();
}

async function openDeletedFiles(
  files: SynchDeletedFile[],
  overrides: Partial<SynchSettingsController> = {},
) {
  openConnectedSettingsTab({
    listDeletedFiles: async () => ({ files, hasMore: false, nextBefore: null }),
    ...overrides,
  });
  await clickModalButton(t("vault.viewDeletedFiles"));
}

describe("SynchSettingTab remote vault settings", () => {
  beforeEach(resetObsidianMocks);

  it("only offers create, connect, sign out, and diagnostics before connection", () => {
    openSettingsTab({ hasAuthenticatedSession: () => true, hasConnectedRemoteVault: () => false });
    expect(buttonTexts()).toEqual([
      t("vault.create"),
      t("vault.connect"),
      t("auth.signOut"),
      t("diagnostics.open"),
    ]);
    expect(getSettingNames()).not.toContain(t("vault.manage"));
    expect(getSettingNames()).not.toContain(t("vault.setting"));
    expect(getSettingNames()).not.toContain(t("deleted.header"));
    expect(getSettingNames()).not.toContain(t("fileSync.header"));
    expect(getSettingNames()).toContain(t("subscription.label"));
    expect(getSettingNames()).toContain(t("diagnostics.header"));
  });

  it("returns to create, connect, and diagnostics after confirmed disconnection", async () => {
    let connected = true;
    const tab = openSettingsTab({
      hasAuthenticatedSession: () => true,
      hasConnectedRemoteVault: () => connected,
      disconnectRemoteVault: async () => {
        connected = false;
      },
    });
    const disconnectClick = findLatestButton(t("sync.disconnect"))?.click();
    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]?.titleEl.text).toBe(t("vault.disconnectConfirmTitle"));
    expect(getCreatedElementTexts()).toContain(t("vault.disconnectConfirm"));

    await findLatestButton(t("vault.disconnect"))?.click();
    await disconnectClick;

    resetObsidianMocks();
    tab.open();
    expect(buttonTexts()).toEqual([
      t("vault.create"),
      t("vault.connect"),
      t("auth.signOut"),
      t("diagnostics.open"),
    ]);
  });

  it("aborts disconnection when confirmation is cancelled", async () => {
    const disconnectRemoteVault = vi.fn(async () => {});
    openConnectedSettingsTab({ disconnectRemoteVault });

    const disconnectClick = findLatestButton(t("sync.disconnect"))?.click();
    expect(getOpenModals()).toHaveLength(1);
    await findLatestButton(t("cancel"))?.click();
    await disconnectClick;

    expect(disconnectRemoteVault).not.toHaveBeenCalled();
    expect(getOpenModals()).toHaveLength(0);
  });

  it("shows Account group with destructive Sign out and Disconnect buttons while connected", () => {
    const tab = openConnectedSettingsTab({
      getAuthStatusLabel: () => t("auth.signedIn", { name: "Alex Rivera" }),
      getRemoteVaultStatusLabel: () => t("vault.loaded", { label: "Personal" }),
      getSyncIntervalMs: () => 60_000,
    });

    expect(getSettingNames()).toEqual(
      expect.arrayContaining([
        t("sync.label"),
        t("storage.label"),
        t("account"),
        t("authentication"),
        t("vault.remote"),
        t("vault.manage"),
        t("deleted.header"),
      ]),
    );
    expect(getSettingDescriptions()).toContain(t("auth.signedIn", { name: "Alex Rivera" }));
    expect(getSettingDescriptions()).toContain(t("vault.loaded", { label: "Personal" }));

    // Sync row contains only routine sync actions before Account buttons.
    expect(buttonTexts().slice(0, 2)).toEqual([t("sync.stop"), t("sync.now")]);

    const signOutButton = findButton(t("auth.signOut"));
    const disconnectButton = findButton(t("sync.disconnect"));
    expect(signOutButton?.destructive).toBe(true);
    expect(disconnectButton?.destructive).toBe(true);

    const accountGroup = tab
      .getSettingDefinitions()
      .find((item) => !("name" in item) && item.heading === t("account"));
    expect(accountGroup && !("name" in accountGroup) ? accountGroup.items : []).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: t("authentication"),
          aliases: expect.arrayContaining([t("auth.signOut")]),
        }),
        expect.objectContaining({
          name: t("vault.remote"),
          aliases: expect.arrayContaining([t("sync.disconnect"), t("vault.disconnect")]),
        }),
      ]),
    );
  });

  it("confirms Sign out once and aborts when cancelled", async () => {
    const signOutDevice = vi.fn(async () => {});
    openConnectedSettingsTab({ signOutDevice });

    const cancelClick = findLatestButton(t("auth.signOut"))?.click();
    expect(getOpenModals()).toHaveLength(1);
    expect(getOpenModals()[0]?.titleEl.text).toBe(t("auth.signOutConfirmTitle"));
    expect(getCreatedElementTexts()).toContain(t("auth.signOutConfirm"));
    await findLatestButton(t("cancel"))?.click();
    await cancelClick;
    expect(signOutDevice).not.toHaveBeenCalled();

    const confirmClick = findButton(t("auth.signOut"))?.click();
    expect(getOpenModals()).toHaveLength(1);
    await findLatestButton(t("auth.signOut"))?.click();
    await confirmClick;
    expect(signOutDevice).toHaveBeenCalledTimes(1);
    expect(getOpenModals()).toHaveLength(0);
  });

  it("keeps destructive confirmed Disconnect reachable when sync is blocked", async () => {
    const disconnectRemoteVault = vi.fn(async () => {});
    openConnectedSettingsTab({
      disconnectRemoteVault,
      getServerCompatibilityStatus: () => ({
        state: "sync_unavailable",
        currentVersion: "1.0.0",
        message: t("sync.unavailable"),
      }),
    });

    const disconnectButton = findButton(t("sync.disconnect"));
    expect(disconnectButton?.destructive).toBe(true);

    const clickPromise = disconnectButton?.click();
    expect(getOpenModals()).toHaveLength(1);
    await findLatestButton(t("cancel"))?.click();
    await clickPromise;
    expect(disconnectRemoteVault).not.toHaveBeenCalled();

    const confirmPromise = disconnectButton?.click();
    await findLatestButton(t("vault.disconnect"))?.click();
    await confirmPromise;
    expect(disconnectRemoteVault).toHaveBeenCalledTimes(1);
  });

  it("shows management, disconnect and deleted file controls after connection", () => {
    openConnectedSettingsTab();

    expect(getSettingNames()).toContain(t("vault.manage"));
    expect(getSettingNames()).toContain(t("vault.changePassword"));
    expect(getSettingNames()).not.toContain(t("vault.setting"));
    expect(buttonTexts()).toContain(t("sharing.title"));
    expect(buttonTexts()).toContain(t("vault.manageRemote"));
    expect(buttonTexts()).toContain(t("vault.changePassword"));
    expect(buttonTexts()).toContain(t("sync.disconnect"));
    expect(getSettingNames()).toContain(t("conflict.header"));
    expect(getSettingNames()).toContain(t("version.header"));
    expect(getSettingNames()).toContain(t("deleted.header"));
    expect(buttonTexts()).toContain(t("conflict.openPane"));
    expect(buttonTexts()).toContain(t("vault.openVersionHistory"));
    expect(buttonTexts()).toContain(t("vault.viewDeletedFiles"));
  });

  it.each([
    ["free", "https://api.synch.run", false],
    ["starter", "https://api.synch.run", true],
    ["plus", "https://api.synch.run", true],
    ["free", "https://self-hosted.example", false],
  ] as const)(
    "always shows Vault sharing for %s plan on %s",
    async (planId, apiBaseUrl, active) => {
      const openVaultSharing = vi.fn(async () => {});
      openConnectedSettingsTab({
        getApiBaseUrl: () => apiBaseUrl,
        getSubscriptionStatus: () => ({
          state: "loaded",
          planId,
          billingInterval: active ? "monthly" : null,
          active,
          status: active ? "active" : "none",
          cancelAtPeriodEnd: false,
          periodEnd: null,
        }),
        openVaultSharing,
      });

      const sharingButton = findButton(t("sharing.title"));
      expect(sharingButton).toBeDefined();
      await sharingButton!.click();
      expect(openVaultSharing).toHaveBeenCalledTimes(1);
    },
  );

  it("opens vault password rotation from settings for connected vaults", async () => {
    const changeVaultPassword = vi.fn(async () => {});
    openConnectedSettingsTab({
      getOrganizationRole: () => "member",
      changeVaultPassword,
    });

    expect(getSettingNames()).toContain(t("vault.changePassword"));
    await findButton(t("vault.changePassword"))?.click();
    expect(changeVaultPassword).toHaveBeenCalledOnce();
  });

  it("opens conflict and version history panes from settings and updates conflict count live", async () => {
    let conflictCount = 2;
    const openConflictPane = vi.fn(async () => {});
    const openVersionHistoryPane = vi.fn(async () => {});
    const tab = openConnectedSettingsTab({
      getConflictCount: () => conflictCount,
      openConflictPane,
      openVersionHistoryPane,
    });

    const conflictButton = findButton(t("conflict.openPane"));
    expect(conflictButton?.buttonEl.classes).toContain("mod-cta");
    await conflictButton?.click();
    expect(openConflictPane).toHaveBeenCalledOnce();

    await findButton(t("vault.openVersionHistory"))?.click();
    expect(openVersionHistoryPane).toHaveBeenCalledOnce();

    conflictCount = 0;
    tab.handleUiEvent({ type: "conflict-count-changed" });
    expect(conflictButton?.buttonEl.classes).not.toContain("mod-cta");
  });

  it("shows an empty deleted files modal", async () => {
    await openDeletedFiles([]);

    expect(getCreatedElementTexts()).toContain(t("deleted.empty"));
    expect(findButton(t("deleted.restoreSelected"))?.disabled).toBe(true);
  });

  it("restores selected deleted files from the modal", async () => {
    const restoreDeletedFiles = vi.fn(restoreFiles);
    await openDeletedFiles([readyFile(), otherFile()], { restoreDeletedFiles });

    const modalToggles = getToggleComponents().slice(-2);
    expect(modalToggles[0]?.disabled).toBe(false);
    expect(modalToggles[1]?.disabled).toBe(false);
    expect(getSettingNames()).toContain("Notes/ready.md");
    expect(getSettingNames()).toContain("Notes/other.md");

    await modalToggles[0]?.change(true);
    await clickModalButton(t("deleted.restoreSelectedCount", { count: 1 }));

    expect(restoreDeletedFiles).toHaveBeenCalledWith([readyFile()]);
  });

  it("identifies failed files and clears the errors after a successful retry", async () => {
    const restoreDeletedFiles = vi
      .fn<SynchSettingsController["restoreDeletedFiles"]>()
      .mockResolvedValueOnce({
        restored: 1,
        failures: [{ entryId: otherFile().entryId, message: "Path occupied" }],
      })
      .mockResolvedValueOnce({ restored: 1, failures: [] });
    await openDeletedFiles([readyFile(), otherFile()], { restoreDeletedFiles });
    await getToggleComponents().slice(-3)[0]?.change(true);
    await clickModalButton(t("deleted.restoreSelectedCount", { count: 2 }));

    const error = "Notes/other.md — Path occupied";
    expect(getCreatedElementTexts()).toContain(error);
    expect(getCreatedElementTexts()).not.toContain("Notes/ready.md — Path occupied");
    const start = getCreatedElementTexts().length;
    await findLatestButton(t("deleted.restoreSelectedCount", { count: 1 }))?.click();
    await nextTask();
    expect(restoreDeletedFiles).toHaveBeenLastCalledWith([otherFile()]);
    expect(getCreatedElementTexts().slice(start)).not.toContain(error);
  });

  it("keeps the restore error for a file no longer listed until manual refresh", async () => {
    let files = [readyFile()];
    await openDeletedFiles(files, {
      listDeletedFiles: async () => ({ files, hasMore: false, nextBefore: null }),
      restoreDeletedFiles: async () => {
        files = [];
        return { restored: 0, failures: [{ entryId: readyFile().entryId, message: "Sync again" }] };
      },
    });
    await getToggleComponents().at(-1)?.change(true);
    await clickModalButton(t("deleted.restoreSelectedCount", { count: 1 }));

    const error = "Notes/ready.md — Sync again";
    expect(getCreatedElementTexts()).toContain(error);
    const start = getCreatedElementTexts().length;
    await findLatestButton(t("refresh"))?.click();
    await nextTask();
    const refreshed = getCreatedElementTexts().slice(start);
    expect(refreshed).toContain(t("deleted.empty"));
    expect(refreshed).not.toContain(error);
  });

  it("toggles all loaded deleted files from the modal", async () => {
    const restoreDeletedFiles = vi.fn(restoreFiles);
    await openDeletedFiles([readyFile(), otherFile()], { restoreDeletedFiles });

    expect(getSettingNames()).toContain("Select all");
    await getToggleComponents().slice(-3)[0]?.change(true);

    expect(findLatestButton(t("deleted.restoreSelectedCount", { count: 2 }))?.disabled).toBe(false);

    await getToggleComponents().slice(-3)[0]?.change(false);

    expect(findLatestButton(t("deleted.restoreSelected"))?.disabled).toBe(true);

    await getToggleComponents().slice(-3)[0]?.change(true);
    await findLatestButton(t("deleted.restoreSelectedCount", { count: 2 }))?.click();
    await nextTask();

    expect(restoreDeletedFiles).toHaveBeenCalledTimes(1);
    expect(restoreDeletedFiles).toHaveBeenCalledWith([readyFile(), otherFile()]);
  });

  it("limits deleted file restore selection to 100 files", async () => {
    const deletedFiles = Array.from({ length: 101 }, (_, index) => ({
      entryId: `entry-${index}`,
      path: `Notes/${index}.md`,
      revision: 3,
      deletedAt: index,
    }));
    const restoreDeletedFiles = vi.fn(restoreFiles);
    await openDeletedFiles(deletedFiles, { restoreDeletedFiles });

    await getToggleComponents().slice(-102)[0]?.change(true);

    expect(findLatestButton(t("deleted.restoreSelectedCount", { count: 100 }))?.disabled).toBe(
      false,
    );
    expect(getNotices()).toContainEqual({
      message: t("deleted.restoreLimit", { count: 100 }),
      timeout: undefined,
    });

    await findLatestButton(t("deleted.restoreSelectedCount", { count: 100 }))?.click();
    await nextTask();

    expect(restoreDeletedFiles).toHaveBeenCalledTimes(1);
    expect(restoreDeletedFiles.mock.calls[0]?.[0]).toHaveLength(100);
  });

  it("purges selected deleted files from the modal", async () => {
    const purgeDeletedFiles = vi.fn(purgeFiles);
    await openDeletedFiles([readyFile(), otherFile()], { purgeDeletedFiles });

    await getToggleComponents().slice(-2)[0]?.change(true);
    await findLatestButton(t("deleted.purgeSelectedCount", { count: 1 }))?.click();
    expect(getCreatedElementTexts()).toContain(t("deleted.purgeConfirm", { count: 1 }));
    await findLatestButton(t("deleted.purgeSelected"))?.click();
    await nextTask();

    expect(purgeDeletedFiles).toHaveBeenCalledWith([readyFile()]);
    expect(getNotices()).toContainEqual({
      message: t("deleted.purgeFinished", {
        summary: t("deleted.purgedCount", { count: 1 }),
      }),
      timeout: undefined,
    });
  });

  it("does not purge selected deleted files when confirmation is cancelled", async () => {
    const purgeDeletedFiles = vi.fn(purgeFiles);
    await openDeletedFiles([readyFile()], { purgeDeletedFiles });

    await getToggleComponents().slice(-1)[0]?.change(true);
    await findLatestButton(t("deleted.purgeSelectedCount", { count: 1 }))?.click();
    await findLatestButton(t("cancel"))?.click();
    await nextTask();

    expect(purgeDeletedFiles).not.toHaveBeenCalled();
  });

  it("keeps pagination available when no deletion on the first page can be opened", async () => {
    const nextBefore = { deletedAt: 10, entryId: "unavailable" };
    const listDeletedFiles = vi
      .fn()
      .mockResolvedValueOnce({ files: [], hasMore: true, nextBefore })
      .mockResolvedValueOnce({ files: [readyFile()], hasMore: false, nextBefore: null });
    openConnectedSettingsTab({ listDeletedFiles });
    await clickModalButton(t("vault.viewDeletedFiles"));
    expect(getCreatedElementTexts()).not.toContain(t("deleted.empty"));
    await findLatestButton(t("loadMore"))?.click();
    await nextTask();
    expect(listDeletedFiles).toHaveBeenNthCalledWith(2, nextBefore, 25);
    expect(getSettingNames()).toContain(readyFile().path);
  });

  it("loads additional deleted file pages from the modal", async () => {
    const listDeletedFiles = vi
      .fn()
      .mockResolvedValueOnce({
        files: [{ entryId: "entry-first", path: "Notes/first.md", revision: 3, deletedAt: 10 }],
        hasMore: true,
        nextBefore: { deletedAt: 10, entryId: "entry-first" },
      })
      .mockResolvedValueOnce({
        files: [{ entryId: "entry-second", path: "Notes/second.md", revision: 4, deletedAt: 9 }],
        hasMore: false,
        nextBefore: null,
      });
    openConnectedSettingsTab({ listDeletedFiles });
    await clickModalButton(t("vault.viewDeletedFiles"));

    expect(getSettingNames()).toContain("Notes/first.md");
    expect(getSettingClasses()).toContainEqual(["synch-deleted-files-load-more"]);
    await findLatestButton(t("loadMore"))?.click();
    await nextTask();

    expect(listDeletedFiles).toHaveBeenNthCalledWith(1, null, 25);
    expect(listDeletedFiles).toHaveBeenNthCalledWith(
      2,
      {
        deletedAt: 10,
        entryId: "entry-first",
      },
      25,
    );
    expect(getSettingNames()).toContain("Notes/first.md");
    expect(getSettingNames()).toContain("Notes/second.md");
  });

  it("previews deleted files from the modal", async () => {
    const previewDeletedFile = vi.fn(async () => textPreview("Notes/ready.md"));
    await openDeletedFiles([readyFile()], { previewDeletedFile });

    expect(getButtonComponents().some((button) => button.text === t("preview"))).toBe(true);
    await clickModalButton(t("preview"));

    expect(previewDeletedFile).toHaveBeenCalledWith("entry-ready", "Notes/ready.md");
    expect(getMarkdownRenderCalls()).toEqual([
      expect.objectContaining({
        markdown: "previous content",
        sourcePath: "Notes/ready.md",
      }),
    ]);
  });

  it("shows a loading state while previewing a deleted file", async () => {
    const { promise: previewPromise, resolve: resolvePreview } =
      Promise.withResolvers<SynchVersionPreview>();
    const previewDeletedFile = vi.fn(() => previewPromise);
    await openDeletedFiles([readyFile()], { previewDeletedFile });
    await clickModalButton(t("preview"));

    expect(findButton(t("preview.loading"))?.disabled).toBe(true);

    resolvePreview(textPreview("Notes/ready.md"));
    await nextTask();

    expect(getMarkdownRenderCalls()).toEqual([
      expect.objectContaining({
        markdown: "previous content",
        sourcePath: "Notes/ready.md",
      }),
    ]);
  });

  it("previews deleted non-markdown text files as raw text", async () => {
    const previewDeletedFile = vi.fn(async () => textPreview("Notes/ready.txt"));
    await openDeletedFiles([readyFile("Notes/ready.txt")], { previewDeletedFile });
    await clickModalButton(t("preview"));

    expect(getMarkdownRenderCalls()).toEqual([]);
    expect(getCreatedElementTexts()).toContain("previous content");
  });

  it("does not show vault configuration sync controls after sign-in", () => {
    openSettingsTab({ hasAuthenticatedSession: () => true });

    expect(getSettingNames()).not.toEqual(
      expect.arrayContaining([
        "Vault configuration sync",
        "App settings",
        "Appearance, themes, and snippets",
        "Hotkeys",
        "Core plugin list",
        "Core plugin settings",
        "Community plugin list",
      ]),
    );
  });
});
