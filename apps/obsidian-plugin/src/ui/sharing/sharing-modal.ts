import {
  App,
  Modal,
  Notice,
  Setting,
  setIcon,
  type ButtonComponent,
} from "obsidian";
import {
  SharingManager,
  type RemoteVaultSession,
  type SharingOrganization,
  type SharingRole,
  type SharingVault,
  type VaultKeyRequest,
} from "@synch/sync-client/remote";
import { openExternalUrl } from "../../adapters/external-browser";
import { t } from "../../i18n";
import { labelSettingControl } from "../accessible-form";

type DisableableControl = {
  setDisabled(disabled: boolean): unknown;
};

export class SharingModal extends Modal {
  private closed = false;
  private busy = false;
  private controls: DisableableControl[] = [];

  constructor(
    app: App,
    private readonly manager: SharingManager,
    private readonly activeSession: () => RemoteVaultSession | null,
    private readonly isCurrentAccount: () => boolean,
    private readonly openOrganizations: () => void,
    private readonly openBilling?: (billingUrl: string | null, paused: boolean) => void,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("synch-sharing-modal");
    this.contentEl.addClass("synch-sharing");
    void this.run();
  }

  onClose(): void {
    this.closed = true;
    this.contentEl.empty();
  }

  private async run(button?: ButtonComponent, action?: () => Promise<void>): Promise<void> {
    if (this.busy || this.closed) return;
    if (!this.isCurrentAccount()) {
      new Notice(t("sharing.accountChanged"));
      this.close();
      return;
    }
    this.busy = true;
    if (button) button.buttonEl.ariaBusy = "true";
    this.controls.forEach((control) => { control.setDisabled(true); });
    try {
      await action?.();
    } catch (error) {
      new Notice(error instanceof Error ? error.message : String(error), 10000);
    } finally {
      try {
        if (!this.closed) await this.refresh();
      } finally {
        if (button) button.buttonEl.ariaBusy = "false";
        this.busy = false;
        this.controls.forEach((control) => { control.setDisabled(false); });
      }
    }
  }

  private openBillingPage(billingUrl: string | null, paused: boolean): void {
    if (this.openBilling) {
      this.openBilling(billingUrl, paused);
      return;
    }
    if (billingUrl) {
      openExternalUrl(billingUrl);
    }
  }

  private async refresh(): Promise<void> {
    if (this.closed) return;
    this.controls = [];
    this.contentEl.empty();
    this.contentEl.createEl("h2", { text: t("sharing.title") });
    const body = this.contentEl.createDiv();
    body.setAttribute("aria-live", "polite");
    const loading = body.createEl("p", { text: t("sharing.loading"), cls: "synch-sharing-hint" });
    const footer = this.contentEl.createDiv({ cls: "synch-sharing-footer" });
    new Setting(footer).addButton((button) => {
      button.setButtonText(t("sharing.organizations")).onClick(this.openOrganizations);
      button.setDisabled(this.busy);
      this.controls.push(button);
      button.buttonEl.addClass("synch-sharing-web-link");
      setIcon(button.buttonEl.createSpan(), "arrow-up-right");
    });
    let refreshButton!: ButtonComponent;
    new Setting(footer).addButton((button) => {
      button.setButtonText(t("sharing.refresh")).setDisabled(this.busy).onClick(() => this.run(button));
      this.controls.push(button);
      refreshButton = button;
      refreshButton.buttonEl.ariaBusy = "true";
      refreshButton.buttonEl.addClass("mod-loading");
    });
    try {
      const vaultId = this.activeSession()?.summary.vaultId;
      const organizations = vaultId ? await this.manager.client.organizations() : [];
      if (this.closed) return;
      loading.remove();
      if (!vaultId || this.activeSession()?.summary.vaultId !== vaultId) {
        body.createEl("p", { text: t("sharing.notConnected"), cls: "synch-sharing-empty" });
        return;
      }
      for (const organization of organizations) {
        const vault = organization.vaults.find((item) => item.id === vaultId);
        if (!vault || (vault.status !== "active" && vault.status !== "pending_key")) continue;
        await this.renderVault(body, organization, vault);
        return;
      }
      body.createEl("p", { text: t("sharing.unavailable"), cls: "synch-sharing-empty" });
    } catch (error) {
      if (this.closed) return;
      loading.remove();
      body.createEl("p", {
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      refreshButton.buttonEl.ariaBusy = "false";
      refreshButton.buttonEl.removeClass("mod-loading");
    }
  }

  private async renderVault(
    parent: HTMLElement,
    organization: SharingOrganization,
    vault: SharingVault,
  ): Promise<void> {
    const section = parent.createDiv({ cls: "synch-sharing-vault" });
    const header = section.createDiv({ cls: "synch-sharing-vault-header" });
    setIcon(header.createSpan({ cls: "synch-sharing-vault-icon" }), "vault");
    const heading = header.createDiv({ cls: "synch-sharing-vault-heading" });
    heading.createEl("h3", { text: vault.name });
    heading.createEl("p", { text: organization.name, cls: "synch-sharing-hint" });
    header.createSpan({
      text: t(vault.status === "pending_key" ? "sharing.accessNeeded" : "sharing.connected"),
      cls: "synch-sharing-badge",
    });
    const access = section.createDiv({ cls: "synch-sharing-panel" });
    if (!organization.sharing.enabled) {
      this.renderUnavailableBanner(access, organization, vault);
      return;
    }
    if (vault.status === "pending_key") {
      access.createEl("p", { text: t("sharing.connectToSetUp"), cls: "synch-sharing-hint" });
      return;
    }

    if (vault.canManage && (organization.role === "owner" || organization.role === "admin")) {
      this.renderMembersSection(access, organization, vault);
    }

    const requests = await this.manager.client.requests(vault.id);
    if (this.closed || this.activeSession()?.summary.vaultId !== vault.id) return;
    const pendingRequests = requests.filter((request) =>
      request.vaultId === vault.id && vault.canManage && request.userId !== this.manager.userId &&
      request.status === "pending" && request.purpose === "enrollment",
    );
    if (pendingRequests.length > 0) {
      const requestsSection = access.createDiv({ cls: "synch-sharing-section" });
      requestsSection.createEl("h4", {
        text: t("sharing.pendingRequestsHeading"),
        cls: "synch-sharing-section-title",
      });
      const requestsCard = requestsSection.createDiv({ cls: "synch-sharing-card" });
      for (const request of pendingRequests) {
        this.approvalForm(requestsCard, vault, request);
      }
    } else if (vault.status === "active") {
      const empty = access.createDiv({ cls: "synch-sharing-empty" });
      setIcon(empty.createSpan(), "users");
      empty.createEl("p", { text: t("sharing.noRequests") });
    }
  }

  private renderUnavailableBanner(
    parent: HTMLElement,
    organization: SharingOrganization,
    vault: SharingVault,
  ): void {
    const paused = vault.shared;
    const banner = parent.createDiv({
      cls: paused
        ? "synch-sharing-banner synch-sharing-banner-warning"
        : "synch-sharing-banner",
    });
    banner.createEl("h4", {
      text: t(paused ? "sharing.pausedTitle" : "sharing.upgradeTitle"),
      cls: "synch-sharing-banner-title",
    });
    banner.createEl("p", {
      text: t(paused ? "sharing.suspended" : "sharing.upgradeBody"),
      cls: "synch-sharing-hint",
    });
    const canOpenBilling =
      organization.role !== "member" &&
      (organization.role === "owner" ||
        organization.role === "admin" ||
        vault.canManage ||
        Boolean(organization.billingUrl));
    if (canOpenBilling) {
      const actionSetting = new Setting(banner);
      actionSetting.settingEl.addClass("synch-sharing-banner-action");
      actionSetting.addButton((button) => {
        button
          .setButtonText(t(paused ? "sharing.restoreCta" : "sharing.upgradeCta"))
          .setCta()
          .setDisabled(this.busy)
          .onClick(() => {
            this.openBillingPage(organization.billingUrl ?? null, paused);
          });
        this.controls.push(button);
      });
    }
  }

  private renderMembersSection(
    parent: HTMLElement,
    organization: SharingOrganization,
    vault: SharingVault,
  ): void {
    const members = vault.members.filter((member) => member.status === "active");
    if (!members.length) return;

    const section = parent.createDiv({ cls: "synch-sharing-section" });
    section.createEl("h4", {
      text: t("sharing.membersHeading"),
      cls: "synch-sharing-section-title",
    });
    const list = section.createDiv({ cls: "synch-sharing-list" });
    const roles = new Map(organization.members?.map((member) => [member.id, member.role]));
    for (const member of members) {
      const row = new Setting(list).setName(member.email || member.name || member.userId);
      const role = roles.get(member.userId);
      if (role) row.setDesc(this.formatRole(role));
      row.settingEl.addClass("synch-sharing-list-row");
    }
  }

  private formatRole(role: SharingRole): string {
    switch (role) {
      case "owner":
        return t("sharing.roleOwner");
      case "admin":
        return t("sharing.roleAdmin");
      case "member":
        return t("sharing.roleMember");
    }
  }

  private approvalForm(
    parent: HTMLElement,
    vault: SharingVault,
    request: VaultKeyRequest,
  ): void {
    const member = vault.members.find(
      (member) => member.userId === request.userId,
    );
    const setting = new Setting(parent)
      .setName(
        `${member?.email ?? request.userId} · ${t("sharing.setup")}`,
      )
      .setDesc(t("sharing.approveHelp"));
    let code = "";
    setting.addText((text) => {
      labelSettingControl(setting, text.inputEl, { label: t("sharing.code") });
      text.setPlaceholder(t("sharing.code")).setDisabled(this.busy).onChange((value) => {
        code = value;
      });
      this.controls.push(text);
    });
    setting.addButton((button) => {
      button.setButtonText(t("sharing.approve")).setDisabled(this.busy).onClick(() =>
        this.run(button, async () => {
          const session = this.activeSession();
          if (session?.summary.vaultId !== vault.id) return;
          await this.manager.approve(request, session.remoteVaultKey, code);
          new Notice(t("sharing.approved", {
            member: member?.email ?? request.userId,
            vault: vault.name,
          }), 6000);
        }),
      );
      this.controls.push(button);
    });
  }
}
