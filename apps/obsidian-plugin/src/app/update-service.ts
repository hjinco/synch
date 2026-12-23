import { serverUpgradeDeadline, SyncRealtimeError } from "@synch/sync-runtime";
import { readDeployment, type Protocol } from "../adapters/deployment-store";
import { getServerDeployment } from "../config";
import { t } from "../i18n";
import type {
  SynchCommunityPluginUpdateStatus,
  SynchServerCompatibilityStatus,
} from "../ui/contracts";
import { SynchPluginUpdateChecker } from "./update-checker";

const PLUGIN_UPDATE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

export interface SynchPluginUpdateServiceDeps {
  getApiBaseUrl: () => string;
  getPluginVersion: () => string;
  refreshUi: () => void;
  onSyncBlocked: () => void;
  notify: (message: string, timeout?: number) => { hide(): void };
}

export class SynchPluginUpdateService {
  private updateNotice?: { hide(): void };
  private readonly pluginUpdateChecker = new SynchPluginUpdateChecker();
  private communityPluginUpdateCheckPromise: Promise<void> | null = null;
  private communityPluginUpdateCheckedAt = 0;
  private communityPluginUpdateStatus: SynchCommunityPluginUpdateStatus;
  private serverCompatibilityStatus: SynchServerCompatibilityStatus = {
    state: "idle",
  };

  constructor(private readonly deps: SynchPluginUpdateServiceDeps) {
    this.communityPluginUpdateStatus = { state: "idle", currentVersion: deps.getPluginVersion() };
  }

  getCommunityPluginUpdateStatus(): SynchCommunityPluginUpdateStatus {
    return this.communityPluginUpdateStatus;
  }

  getServerCompatibilityStatus(): SynchServerCompatibilityStatus {
    return this.serverCompatibilityStatus;
  }

  isSyncBlocked(): boolean {
    const { state } = this.serverCompatibilityStatus;
    return state !== "idle" && state !== "server_update_recommended";
  }

  getSyncBlockedMessage(): string {
    return this.serverCompatibilityStatus.state === "idle"
      ? t("plugin.updateRequiredStatus")
      : this.serverCompatibilityStatus.message;
  }

  async ensureCommunityPluginUpdateCheck(): Promise<void> {
    if (getServerDeployment(this.deps.getApiBaseUrl()) !== "official_cloud") {
      this.clearCommunityPluginUpdateStatus();
      return;
    }

    if (this.communityPluginUpdateCheckPromise) {
      await this.communityPluginUpdateCheckPromise;
      return;
    }

    if (
      this.communityPluginUpdateStatus.state !== "idle" &&
      Date.now() - this.communityPluginUpdateCheckedAt < PLUGIN_UPDATE_CHECK_INTERVAL_MS
    ) {
      return;
    }

    await this.checkCommunityPluginUpdate();
  }

  async retryCommunityPluginUpdateCheck(): Promise<void> {
    if (getServerDeployment(this.deps.getApiBaseUrl()) !== "official_cloud") {
      this.clearCommunityPluginUpdateStatus();
      return;
    }

    await this.checkCommunityPluginUpdate();
  }

  clearCommunityPluginUpdateStatus(): void {
    this.communityPluginUpdateStatus = {
      state: "idle",
      currentVersion: this.deps.getPluginVersion(),
    };
    this.communityPluginUpdateCheckedAt = 0;
    this.communityPluginUpdateCheckPromise = null;
  }

  clearServerBlock(): boolean {
    const { state } = this.serverCompatibilityStatus;
    if (state !== "server_update_required" && state !== "sync_unavailable") return false;
    this.resetServerCompatibility();
    return true;
  }

  resetServerCompatibility(): void {
    this.updateNotice?.hide();
    this.updateNotice = undefined;
    this.serverCompatibilityStatus = { state: "idle" };
  }

  async restoreServerNotice(): Promise<void> {
    const base = this.deps.getApiBaseUrl();
    if (!serverUpgradeDeadline() || getServerDeployment(base) !== "self_hosted") return;
    // Only the notice is best-effort. A live handshake still requires a valid record.
    const stored = await readDeployment(base).catch(() => "unknown" as const);
    if (stored === "v2") this.confirmServer(base, stored);
  }

  confirmServer(base: string, protocol: Protocol): void {
    if (base !== this.deps.getApiBaseUrl() || this.isSyncBlocked()) return;
    const recommended = this.serverCompatibilityStatus.state === "server_update_recommended";
    if (protocol === "v3") {
      if (!recommended) return;
      this.resetServerCompatibility();
    } else {
      if (recommended) return;
      const deadline = serverUpgradeDeadline();
      if (!deadline || getServerDeployment(base) !== "self_hosted") return;
      this.serverCompatibilityStatus = {
        state: "server_update_recommended",
        currentVersion: this.deps.getPluginVersion(),
        message: t("plugin.serverUpdateRecommended", { deadline }),
      };
    }
    this.deps.refreshUi();
  }

  handleCompatibilityError(error: unknown): boolean {
    if (!(error instanceof SyncRealtimeError)) return false;
    if (error.code !== "server_update_required" && error.code !== "update_required") return false;
    if (this.isSyncBlocked()) return true;

    const currentVersion = this.deps.getPluginVersion();
    if (error.code === "update_required") {
      this.serverCompatibilityStatus = {
        state: "update_required",
        currentVersion,
        message: t("plugin.latestAvailable"),
      };
    } else {
      const selfHosted = getServerDeployment(this.deps.getApiBaseUrl()) === "self_hosted";
      this.serverCompatibilityStatus = selfHosted
        ? {
            state: "server_update_required",
            currentVersion,
            message: t("plugin.serverUpdateRequired"),
          }
        : { state: "sync_unavailable", currentVersion, message: t("sync.unavailable") };
    }
    this.deps.onSyncBlocked();
    this.updateNotice = this.deps.notify(this.serverCompatibilityStatus.message, 0);
    this.deps.refreshUi();
    return true;
  }

  private async checkCommunityPluginUpdate(): Promise<void> {
    if (getServerDeployment(this.deps.getApiBaseUrl()) !== "official_cloud") {
      this.clearCommunityPluginUpdateStatus();
      return;
    }

    if (this.communityPluginUpdateCheckPromise) {
      await this.communityPluginUpdateCheckPromise;
      return;
    }

    this.communityPluginUpdateStatus = {
      state: "checking",
      currentVersion: this.deps.getPluginVersion(),
    };
    this.communityPluginUpdateCheckPromise = this.pluginUpdateChecker
      .check(this.deps.getPluginVersion())
      .then((status) => {
        this.communityPluginUpdateStatus = status;
      })
      .catch((error) => {
        this.communityPluginUpdateStatus = {
          state: "failed",
          currentVersion: this.deps.getPluginVersion(),
          error: error instanceof Error ? error.message : String(error),
        };
      })
      .finally(() => {
        this.communityPluginUpdateCheckedAt = Date.now();
        this.communityPluginUpdateCheckPromise = null;
        this.deps.refreshUi();
      });

    await this.communityPluginUpdateCheckPromise;
  }
}
