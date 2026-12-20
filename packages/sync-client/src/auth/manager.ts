import { hostTimers } from "@synch/sync-transport/platform";
import { isOffline as detectOffline, isOfflineLikeError, type OfflineDetector } from "@synch/sync-transport/http";
import {
  AuthClient,
  type AuthenticatedUserSession,
  type DeviceAuthorizationPollResult,
  type DeviceAuthorizationStart,
} from "./client";
import { sessionReadiness, type AuthReadiness, type AuthStatus } from "./session";
import type { AuthSessionTokenStore } from "./session-token-store";

// Auth events that require user notification. Message formatting lives in the
// host app layer.
export type AuthNoticeEvent =
  | { type: "approval_received" }
  | { type: "signed_in" }
  | { type: "device_sign_in_failed"; message: string }
  | { type: "device_sign_in_expired" }
  | { type: "device_sign_in_canceled" }
  | { type: "device_sign_in_starting" }
  | { type: "opening_browser"; code: string }
  | { type: "signed_out" };

export interface AuthManagerDeps {
  sessionTokenStore: AuthSessionTokenStore;
  getApiBaseUrl: () => string;
  refreshUi: () => void;
  authClient: AuthClient;
  notify: (event: AuthNoticeEvent) => void;
  getLocale: () => string;
  /** Optional app callback URI advertised by the host application. */
  deviceLoginReturnUri?: string;
  openExternalUrl?: (url: string) => void;
  delay?: (ms: number) => Promise<void>;
  isOffline?: OfflineDetector;
}

interface DeviceLoginRun {
  state: "starting" | "cancelled" | DeviceAuthorizationStart;
}

export class AuthManager {
  private authSessionToken = "";
  private status: AuthStatus = { state: "not_signed_in" };
  private readonly authClient: AuthClient;
  private deviceLoginRun: DeviceLoginRun | null = null;

  constructor(private readonly deps: AuthManagerDeps) {
    this.authClient = deps.authClient;
  }

  // A successful authenticated request can verify a saved session before its
  // display name is needed. A rejected request may only concern the resource.
  async initialize(verifySession?: () => Promise<void>, signal?: AbortSignal): Promise<void> {
    this.authSessionToken = await this.deps.sessionTokenStore.read();
    this.status = { state: "not_signed_in" };
    if (!this.authSessionToken || signal?.aborted) return;

    if (verifySession && !detectOffline(this.deps.isOffline)) {
      const token = this.authSessionToken;
      try {
        await verifySession();
        if (!signal?.aborted && token === this.authSessionToken) {
          this.status = { state: "signed_in", displayName: "" };
        }
        return;
      } catch (error) {
        if (signal?.aborted || token !== this.authSessionToken) return;
        if (isOfflineLikeError(error, this.deps.isOffline)) {
          this.status = { state: "pending_network" };
          return;
        }
      }
    }
    await this.refreshReadiness();
  }

  async ensureDisplayName(): Promise<void> {
    if (this.status.state === "signed_in" && !this.status.displayName) await this.refreshIdentity();
  }

  getAuthSessionToken(): string {
    return this.authSessionToken;
  }

  getAuthStatus(): AuthStatus {
    return { ...this.status };
  }

  hasAuthenticatedSession(): boolean {
    return this.status.state === "signed_in";
  }

  getReadiness(): AuthReadiness {
    return sessionReadiness(this.authSessionToken, this.status);
  }

  async refreshReadiness(): Promise<AuthReadiness> {
    const readiness = this.getReadiness();
    if (readiness.state === "anonymous") {
      this.status = { state: "not_signed_in" };
      return readiness;
    }

    if (readiness.state === "verified") return readiness;

    if (detectOffline(this.deps.isOffline)) {
      this.status = { state: "pending_network" };
      return this.getReadiness();
    }

    if (readiness.state === "rejected") return readiness;

    await this.refreshIdentity();
    return this.getReadiness();
  }

  isDeviceLoginInProgress(): boolean {
    return this.deviceLoginRun !== null && this.deviceLoginRun.state !== "cancelled";
  }

  async beginDeviceLogin(): Promise<boolean> {
    const activeRun = this.deviceLoginRun;
    if (activeRun && activeRun.state !== "cancelled") {
      if (activeRun.state === "starting") {
        this.deps.notify({ type: "device_sign_in_starting" });
      } else {
        this.openDeviceLogin(activeRun.state);
      }
      return false;
    }

    const run: DeviceLoginRun = { state: "starting" };
    this.deviceLoginRun = run;
    this.deps.refreshUi();
    const apiBaseUrl = this.deps.getApiBaseUrl();

    try {
      const authorization = await this.authClient.startDeviceAuthorization(
        apiBaseUrl,
      );
      if (!this.isActiveDeviceLoginRun(run)) {
        return true;
      }

      run.state = authorization;
      this.deps.refreshUi();

      this.openDeviceLogin(authorization);

      let pollDelayMs = authorization.interval * 1000;
      const deadline = Date.now() + authorization.expiresIn * 1000;

      while (this.isActiveDeviceLoginRun(run) && Date.now() < deadline) {
        await this.wait(pollDelayMs);

        if (!this.isActiveDeviceLoginRun(run)) {
          return true;
        }

        const poll = await this.authClient.pollDeviceAuthorization(
          apiBaseUrl,
          authorization.deviceCode,
        );

        if (!this.isActiveDeviceLoginRun(run)) {
          return true;
        }

        if (poll.status === "approved") {
          this.deps.notify({ type: "approval_received" });
          const completed = await this.completeDeviceLogin(poll, run);
          if (completed) {
            this.deps.notify({ type: "signed_in" });
          }
          return true;
        }

        if (poll.status === "pending" || poll.status === "slow_down") {
          pollDelayMs = poll.intervalMs;
          continue;
        }

        this.deps.notify({ type: "device_sign_in_failed", message: poll.message });
        return true;
      }

      if (this.isActiveDeviceLoginRun(run)) {
        this.deps.notify({ type: "device_sign_in_expired" });
      }
      return true;
    } catch (error) {
      if (!this.isActiveDeviceLoginRun(run)) {
        return true;
      }

      const message = error instanceof Error ? error.message : String(error);
      this.deps.notify({ type: "device_sign_in_failed", message });
      return true;
    } finally {
      if (this.deviceLoginRun === run) {
        this.deviceLoginRun = null;
        this.deps.refreshUi();
      }
    }
  }

  cancelDeviceLogin(): void {
    const run = this.deviceLoginRun;
    if (!run || run.state === "cancelled") {
      return;
    }

    run.state = "cancelled";
    this.deps.notify({ type: "device_sign_in_canceled" });
    this.deps.refreshUi();
  }

  async signOutDevice(): Promise<void> {
    if (!this.authSessionToken.trim()) {
      return;
    }

    const apiBaseUrl = this.deps.getApiBaseUrl();

    try {
      if (this.authSessionToken) {
        await this.authClient.signOut(
          apiBaseUrl,
          this.authSessionToken,
        );
      }
    } finally {
      await this.clearLocalAuthSession();
      this.deps.refreshUi();
    }

    this.deps.notify({ type: "signed_out" });
  }

  private async completeDeviceLogin(
    poll: Extract<DeviceAuthorizationPollResult, { status: "approved" }>,
    run: DeviceLoginRun,
  ): Promise<boolean> {
    if (!this.isActiveDeviceLoginRun(run)) {
      return false;
    }

    const session = await this.authClient.getAuthenticatedUser(
      this.deps.getApiBaseUrl(),
      poll.accessToken,
    );
    if (!session) {
      throw new Error("approved device authorization did not create a session");
    }

    if (!this.isActiveDeviceLoginRun(run)) {
      return false;
    }

    this.authSessionToken = poll.accessToken;
    this.applyVerifiedSession(session);
    await this.deps.sessionTokenStore.write(this.authSessionToken);
    this.deps.refreshUi();
    return true;
  }

  private isActiveDeviceLoginRun(run: DeviceLoginRun): boolean {
    return this.deviceLoginRun === run && run.state !== "cancelled";
  }

  private openDeviceLogin(authorization: DeviceAuthorizationStart): void {
    this.deps.notify({ type: "opening_browser", code: authorization.userCode });
    const localized = withQueryParam(authorization.verificationUriComplete, "lang", this.deps.getLocale());
    const returnUri = this.deps.deviceLoginReturnUri;
    const url = returnUri ? withQueryParam(localized, "return_uri", returnUri) : localized;
    if (this.deps.openExternalUrl) {
      this.deps.openExternalUrl(url);
      return;
    }

    if (typeof window !== "undefined" && typeof window.open === "function") {
      window.open(url, "_blank", "noopener,noreferrer");
      return;
    }

    throw new Error("openExternalUrl is required in this environment");
  }

  private wait(ms: number): Promise<void> {
    if (this.deps.delay) {
      return this.deps.delay(ms);
    }

    return new Promise((resolve) => {
      hostTimers().setTimeout(resolve, ms);
    });
  }

  // Manual sync and an online event can both retry the same startup check.
  private identityRequest?: { status: AuthStatus; done: Promise<void> };

  private async refreshIdentity(): Promise<void> {
    const status = this.status;
    if (this.identityRequest?.status === status) return this.identityRequest.done;
    const done = this.loadIdentity(status);
    this.identityRequest = { status, done };
    try {
      await done;
    } finally {
      if (this.identityRequest?.done === done) this.identityRequest = undefined;
    }
  }

  private async loadIdentity(status: AuthStatus): Promise<void> {
    const displayOnly = status.state === "signed_in";
    let session: AuthenticatedUserSession | null;
    try {
      session = await this.authClient.getAuthenticatedUser(this.deps.getApiBaseUrl(), this.authSessionToken);
    } catch (error) {
      if (status !== this.status || displayOnly) return;
      this.status = isOfflineLikeError(error, this.deps.isOffline)
        ? { state: "pending_network" }
        : { state: "needs_relogin" };
      this.deps.refreshUi();
      return;
    }
    if (status !== this.status) return;
    // A display-only lookup must not change readiness or trigger empty-name render loops.
    if (displayOnly && !session?.email && !session?.name) return;
    if (session) this.applyVerifiedSession(session);
    else this.status = { state: "needs_relogin" };
    this.deps.refreshUi();
  }

  private applyVerifiedSession(session: AuthenticatedUserSession): void {
    this.status = {
      state: "signed_in",
      displayName: session.email || session.name || "",
    };
  }

  private async clearLocalAuthSession(): Promise<void> {
    this.authSessionToken = "";
    this.status = { state: "not_signed_in" };
    await this.deps.sessionTokenStore.clear();
  }
}

function withQueryParam(url: string, name: string, value: string): string {
  try {
    const target = new URL(url);
    target.searchParams.set(name, value);
    return target.toString();
  } catch {
    return url;
  }
}
