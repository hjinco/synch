import * as runtime from "@synch/sync-runtime";
import { afterEach, expect, it, vi } from "bun:test";
import { confirmDeployment } from "../adapters/deployment-store";
import { setSynchLanguagePreference, t } from "../i18n";
import { SynchPluginUpdateService } from "./update-service";

const deadline = "2027-01-15";
const base = "https://upgrade.example.org";

afterEach(() => { vi.restoreAllMocks(); setSynchLanguagePreference("auto"); });

function setup(url = base, grace = true) {
  vi.spyOn(runtime, "serverUpgradeDeadline").mockReturnValue(grace ? deadline : undefined);
  const setMessage = vi.fn();
  const deps = {
    getApiBaseUrl: () => url,
    getPluginVersion: () => "1.0.0",
    notify: vi.fn(() => ({ hide: vi.fn(), setMessage })),
    refreshUi: vi.fn(),
    onSyncBlocked: vi.fn(),
  };
  return { service: new SynchPluginUpdateService(deps), setMessage, ...deps };
}

it("restores a self-hosted notice offline, then clears it when the same server upgrades", async () => {
  const { service, refreshUi, notify, onSyncBlocked } = setup();
  await confirmDeployment(base, "v2");
  await service.restoreServerNotice();
  expect(service.clearServerBlock()).toBe(false);
  service.confirmServer(base, "v2");
  expect(service.getServerCompatibilityStatus()).toMatchObject({
    state: "server_update_recommended", message: t("plugin.serverUpdateRecommended", { deadline }),
  });
  expect(service.isSyncBlocked()).toBe(false);
  expect(refreshUi).toHaveBeenCalledOnce();
  service.confirmServer("https://elsewhere.example.org", "v3");
  expect(refreshUi).toHaveBeenCalledOnce();
  service.confirmServer(base, await confirmDeployment(base, "v3"));
  expect(service.getServerCompatibilityStatus()).toEqual({ state: "idle" });
  await service.restoreServerNotice();
  expect(refreshUi).toHaveBeenCalledTimes(2);
  expect(notify).not.toHaveBeenCalled();
  expect(onSyncBlocked).not.toHaveBeenCalled();
});

it("never recommends a server upgrade for Managed or a previous URL", () => {
  const managed = "https://api.synch.run";
  const { service, refreshUi } = setup(managed);
  service.confirmServer(managed, "v2");
  service.confirmServer(base, "v2");
  expect(refreshUi).not.toHaveBeenCalled();
});

it.each(["https://api.synch.run", "https://preview.api.synch.run"])(
  "pauses safely on %s without asking the user to update the server",
  (url) => {
    const { service, notify, onSyncBlocked } = setup(url);
    const failure = new runtime.SyncRealtimeError("server_update_required", "Update the Synch server to 2026.12.15");
    expect(service.handleCompatibilityError(failure)).toBe(true);
    expect(service.isSyncBlocked()).toBe(true);
    expect(service.getServerCompatibilityStatus()).toMatchObject({
      state: "sync_unavailable", message: t("sync.unavailable"),
    });
    expect(notify).toHaveBeenCalledWith(t("sync.unavailable"), 0);
    expect(onSyncBlocked).toHaveBeenCalledOnce();
    expect(service.clearServerBlock()).toBe(true);
    expect(service.isSyncBlocked()).toBe(false);
    expect(service.handleCompatibilityError(new runtime.SyncRealtimeError("update_required", "Update client"))).toBe(true);
    expect(service.clearServerBlock()).toBe(false);
    expect(service.getServerCompatibilityStatus()).toMatchObject({ state: "update_required" });
  },
);

it("blocks a rejected self-hosted server even without an upgrade notice", () => {
  const { service, notify, onSyncBlocked } = setup(base, false);
  service.confirmServer(base, "v2");
  expect(service.getServerCompatibilityStatus()).toEqual({ state: "idle" });
  const failure = new runtime.SyncRealtimeError("server_update_required", "Update server");
  expect(service.handleCompatibilityError(failure)).toBe(true);
  expect(service.handleCompatibilityError(failure)).toBe(true);
  expect(service.isSyncBlocked()).toBe(true);
  expect(notify).toHaveBeenCalledWith(t("plugin.serverUpdateRequired"), 0);
  expect(onSyncBlocked).toHaveBeenCalledOnce();
});

it("translates the existing server warning and blocking notice after language changes", () => {
  const { service, notify, onSyncBlocked, setMessage } = setup();
  setSynchLanguagePreference("uk");
  service.confirmServer(base, "v2");
  setSynchLanguagePreference("ru");
  expect(service.getServerCompatibilityStatus()).toMatchObject({
    message: t("plugin.serverUpdateRecommended", { deadline }),
  });
  service.handleCompatibilityError(new runtime.SyncRealtimeError("server_update_required", "Update"));
  setSynchLanguagePreference("uk");
  service.refreshNoticeLanguage();
  expect(service.getSyncBlockedMessage()).toBe(t("plugin.serverUpdateRequired"));
  expect(setMessage).toHaveBeenCalledWith(t("plugin.serverUpdateRequired"));
  expect(notify).toHaveBeenCalledOnce();
  expect(onSyncBlocked).toHaveBeenCalledOnce();
});
