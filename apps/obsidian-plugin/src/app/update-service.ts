import { minimumApiVersion, SyncRealtimeError } from "@synch/sync-runtime";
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
  onUpdateRequired: () => void;
  notify: (message: string, timeout?: number) => void;
}

export class SynchPluginUpdateService {
  private readonly pluginUpdateChecker = new SynchPluginUpdateChecker();
  private communityPluginUpdateCheckPromise: Promise<void> | null = null;
  private communityPluginUpdateCheckedAt = 0;
  private communityPluginUpdateStatus: SynchCommunityPluginUpdateStatus = {
    state: "idle",
    currentVersion: this.deps.getPluginVersion(),
  };
  private serverCompatibilityStatus: SynchServerCompatibilityStatus = {
    state: "idle",
  };

  constructor(private readonly deps: SynchPluginUpdateServiceDeps) {}

  getCommunityPluginUpdateStatus(): SynchCommunityPluginUpdateStatus {
    return this.communityPluginUpdateStatus;
  }

  getServerCompatibilityStatus(): SynchServerCompatibilityStatus {
    return this.serverCompatibilityStatus;
  }

  isUpdateRequired(): boolean {
    return this.serverCompatibilityStatus.state !== "idle";
  }

  getUpdateRequiredMessage(): string {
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

  resetServerCompatibility(): void {
    this.serverCompatibilityStatus = { state: "idle" };
  }

  handleCompatibilityError(error: unknown): boolean {
    if (!(error instanceof SyncRealtimeError)) return false;
    const minimum = minimumApiVersion();
    const serverUpdate = error.code === "server_update_required" && minimum !== undefined;
    if (!serverUpdate && error.code !== "update_required") return false;
    if (this.isUpdateRequired()) return true;
    const message = serverUpdate
      ? t("plugin.serverUpdateRequired", { version: minimum })
      : t("plugin.latestAvailable");
    this.serverCompatibilityStatus = {
      state: serverUpdate ? "server_update_required" : "update_required", currentVersion: this.deps.getPluginVersion(), message,
    };
    this.deps.onUpdateRequired();
    this.deps.notify(message, 0);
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
