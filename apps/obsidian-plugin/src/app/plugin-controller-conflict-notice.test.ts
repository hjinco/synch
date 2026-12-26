/** @jest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from "bun:test";

import { t } from "../i18n";
import { getNotices, resetObsidianMocks } from "../test-stubs/obsidian";
import { createTestPlugin } from "../test-support/test-plugin";
import { SynchPluginController } from "./plugin-controller";

type SyncControllerNoticeAccess = {
  syncController: {
    notifySyncConflict(event: {
      op: "upsert" | "delete";
      reason?: "local_pending_mutation" | "remote_path_collision";
      originalPath: string;
      conflictPath: string | null;
    }): void;
  };
};

describe("SynchPluginController actionable conflict notices", () => {
  beforeEach(resetObsidianMocks);

  it("emits a 10-second DocumentFragment notice with an Open conflict view button that opens the pane and hides the notice", () => {
    const controller = new SynchPluginController({
      plugin: createTestPlugin(),
      refreshUi: vi.fn(),
    });
    const openConflictPane = vi.spyOn(controller, "openConflictPane").mockResolvedValue(undefined);
    const conflictPath = "Projects/Q4 Launch Plan.sync-conflict-20261220-100000.md";

    (controller as unknown as SyncControllerNoticeAccess).syncController.notifySyncConflict({
      op: "upsert",
      originalPath: "Projects/Q4 Launch Plan.md",
      conflictPath,
    });

    const notices = getNotices();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.timeout).toBe(10_000);
    const fragment = notices[0]?.message;
    expect(fragment).toBeInstanceOf(DocumentFragment);
    if (!(fragment instanceof DocumentFragment)) {
      throw new Error("Expected DocumentFragment conflict notice");
    }

    expect(fragment.querySelector(".synch-conflict-notice-message")?.textContent).toBe(
      t("sync.conflictLocalSaved", { path: conflictPath }),
    );
    const button = fragment.querySelector<HTMLButtonElement>("button.synch-conflict-notice-button");
    expect(button?.type).toBe("button");
    expect(button?.textContent).toBe(t("conflict.openPane"));

    button?.click();
    expect(openConflictPane).toHaveBeenCalledOnce();
    expect(getNotices()).toHaveLength(0);
  });

  it("only offers the conflict view when a conflict copy exists", () => {
    const controller = new SynchPluginController({
      plugin: createTestPlugin(),
      refreshUi: vi.fn(),
    });
    const notify = (controller as unknown as SyncControllerNoticeAccess).syncController;

    notify.notifySyncConflict({
      op: "upsert",
      reason: "remote_path_collision",
      originalPath: "Note.md",
      conflictPath: "Note.sync-conflict-1.md",
    });
    notify.notifySyncConflict({
      op: "delete",
      originalPath: "Deleted.md",
      conflictPath: null,
    });

    notify.notifySyncConflict({
      op: "upsert",
      originalPath: "Edited.md",
      conflictPath: null,
    });

    const notices = getNotices();
    expect(notices).toHaveLength(3);
    for (const notice of notices) expect(notice.timeout).toBe(10_000);
    const collision = notices[0]!.message as DocumentFragment;
    expect(collision.textContent).toContain(t("sync.pathCollision", { path: "Note.sync-conflict-1.md" }));
    expect(collision.querySelector("button")?.textContent).toBe(t("conflict.openPane"));
    expect(notices[1]?.message).toBe(t("sync.conflictRemoteKept", { path: "Deleted.md" }));
    expect(notices[2]?.message).toBe(t("sync.conflictRemoteKept", { path: "Edited.md" }));
  });
});
