import { App } from "obsidian";
import { beforeEach, describe, expect, it } from "bun:test";

import { t } from "../../i18n";
import { getTextComponents, resetObsidianMocks } from "../../test-stubs/obsidian";
import { SyncLogsModal } from "./sync-logs-modal";

beforeEach(resetObsidianMocks);

describe("SyncLogsModal", () => {
  it("sets a non-empty accessible name on the readonly sync logs textarea", () => {
    const modal = new SyncLogsModal(new App(), {
      getSyncLogs: () => ({ count: 1, text: "2026-12-20 INFO synced" }),
      clearSyncLogs: () => {},
      subscribeSyncLogs: () => () => {},
    });

    modal.open();

    const textArea = getTextComponents()[0]?.inputEl;
    expect(textArea?.readOnly).toBe(true);
    expect(textArea?.getAttribute("aria-label")).toBe(t("diagnostics.title"));
    modal.close();
  });
});
