import {
  App,
  Modal,
  Notice,
  Setting,
  setIcon,
  type ButtonComponent,
  type TextComponent,
} from "obsidian";
import {
  SharingManager,
  type RemoteVaultSession,
  type SharingOrganization,
  type SharingOrganizationMember,
  type SharingRole,
  type SharingVault,
  type VaultKeyRequest,
} from "@synch/sync-client/remote";
import { openExternalUrl } from "../../adapters/external-browser";
import { t } from "../../i18n";
import { openConfirmModal } from "../modals/confirm-modal";

type DisableableControl = {
  setDisabled(disabled: boolean): unknown;
};
import { labelSettingControl } from "../accessible-form";

export class SharingModal extends Modal {
  private closed = false;
  private busy = false;
  private controls: DisableableControl[] = [];
  private inviteLinks = new Map<string, { invitationId: string; url: string }>();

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
    this.controls.forEach((control) => {
      control.setDisabled(true);
    });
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
        this.controls.forEach((control) => {
          control.setDisabled(false);
        });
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
      button
        .setButtonText(t("sharing.refresh"))
        .setDisabled(this.busy)
        .onClick(() => this.run(button));
      this.controls.push(button);
      refreshButton = button;
      refreshButton.buttonEl.ariaBusy = "true";
      refreshButton.buttonEl.addClass("mod-loading");
    });
    try {
      const organizations = await this.manager.client.organizations();
      if (this.closed) return;
      loading.remove();
      let vaultCount = 0;
      const renderedOrgManagement = new Set<string>();
      for (const organization of organizations) {
        const vaults = organization.vaults.filter(
          (vault) => vault.status === "active" || vault.status === "pending_key",
        );
        if (!vaults.length) continue;
        vaultCount += vaults.length;
        for (const vault of vaults) {
          try {
            const showOrgManagement =
              Boolean(organization.id) &&
              vault.status === "active" &&
              !renderedOrgManagement.has(organization.id);
            if (showOrgManagement) {
              renderedOrgManagement.add(organization.id);
            }
            await this.renderVault(body, organization, vault, showOrgManagement);
            if (this.closed) return;
          } catch (error) {
            body.createEl("p", {
              text: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      if (!vaultCount)
        body.createEl("p", { text: t("sharing.noVaults"), cls: "synch-sharing-empty" });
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
    showOrgManagement: boolean,
  ): Promise<void> {
    const section = parent.createDiv({ cls: "synch-sharing-vault" });
    const header = section.createDiv({ cls: "synch-sharing-vault-header" });
    setIcon(header.createSpan({ cls: "synch-sharing-vault-icon" }), "vault");
    const heading = header.createDiv({ cls: "synch-sharing-vault-heading" });
    heading.createEl("h3", { text: vault.name });
    heading.createEl("p", { text: organization.name, cls: "synch-sharing-hint" });
    const key =
      this.activeSession()?.summary.vaultId === vault.id
        ? this.activeSession()?.remoteVaultKey
        : undefined;
    header.createSpan({
      text: t(
        vault.status === "pending_key"
          ? "sharing.accessNeeded"
          : key
            ? "sharing.connected"
            : "sharing.notConnected",
      ),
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
    const canManageOrganization =
      Boolean(organization.id) && (organization.role === "owner" || organization.role === "admin");

    if (canManageOrganization) {
      if (showOrgManagement) {
        this.renderInviteSection(access, organization);
      }
      this.renderMembersSection(access, organization, vault);
      if (showOrgManagement) {
        this.renderPendingInvitationsSection(access, organization);
      }
    }

    const requests = await this.manager.client.requests(vault.id);
    if (this.closed) return;
    const pendingRequests = requests.filter(
      (request) =>
        vault.canManage &&
        request.userId !== this.manager.userId &&
        request.status === "pending" &&
        request.purpose === "enrollment",
    );
    if (pendingRequests.length > 0) {
      const requestsSection = access.createDiv({ cls: "synch-sharing-section" });
      requestsSection.createEl("h4", {
        text: t("sharing.pendingRequestsHeading"),
        cls: "synch-sharing-section-title",
      });
      const requestsCard = requestsSection.createDiv({ cls: "synch-sharing-card" });
      for (const request of pendingRequests) {
        this.approvalForm(requestsCard, vault, request, key);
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
      cls: paused ? "synch-sharing-banner synch-sharing-banner-warning" : "synch-sharing-banner",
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

  private renderInviteSection(parent: HTMLElement, organization: SharingOrganization): void {
    const section = parent.createDiv({ cls: "synch-sharing-section" });
    const header = section.createDiv({ cls: "synch-sharing-section-header" });
    header.createEl("h4", {
      text: t("sharing.inviteHeading"),
      cls: "synch-sharing-section-title",
    });
    const usedSeats = organization.members?.length ?? 0;
    const limit = organization.sharing.memberLimit;
    header.createSpan({
      text:
        limit > 0
          ? t("sharing.seatsUsed", { used: usedSeats, limit })
          : t("sharing.seatsUnlimited", { used: usedSeats }),
      cls: "synch-sharing-seat-usage",
    });

    let email = "";
    let role: "admin" | "member" = "member";
    const formSetting = new Setting(section);
    formSetting.settingEl.addClass("synch-sharing-invite-form");
    formSetting.addText((text) => {
      text
        .setPlaceholder(t("sharing.invitePlaceholder"))
        .setDisabled(this.busy)
        .onChange((value) => {
          email = value;
        });
      text.inputEl.type = "email";
      this.controls.push(text);
    });
    formSetting.addDropdown((dropdown) => {
      dropdown.addOption("member", t("sharing.roleMember"));
      if (organization.role === "owner") {
        dropdown.addOption("admin", t("sharing.roleAdmin"));
      }
      dropdown
        .setValue(role)
        .setDisabled(this.busy)
        .onChange((value) => {
          role = value === "admin" ? "admin" : "member";
        });
      this.controls.push(dropdown);
    });
    formSetting.addButton((button) => {
      button
        .setButtonText(t("sharing.sendInvite"))
        .setCta()
        .setDisabled(this.busy)
        .onClick(() => {
          const trimmed = email.trim();
          if (!trimmed) {
            new Notice(t("sharing.inviteEmailRequired"), 6000);
            return;
          }
          void this.run(button, async () => {
            const result = await this.manager.client.inviteMember(organization.id, trimmed, role);
            if (result.emailSent) {
              this.inviteLinks.delete(organization.id);
              new Notice(t("sharing.inviteSent", { email: trimmed }), 6000);
            } else {
              this.inviteLinks.set(organization.id, {
                invitationId: result.id,
                url: result.url,
              });
              new Notice(t("sharing.inviteLinkReady"), 6000);
            }
          });
        });
      this.controls.push(button);
    });

    const fallbackLink = this.inviteLinks.get(organization.id);
    if (fallbackLink) {
      const linkBox = section.createDiv({ cls: "synch-sharing-invite-link" });
      const linkSetting = new Setting(linkBox);
      linkSetting.settingEl.addClass("synch-sharing-invite-link-row");
      let linkInput!: TextComponent;
      linkSetting.addText((text) => {
        text.setValue(fallbackLink.url).setDisabled(this.busy);
        text.inputEl.readOnly = true;
        linkInput = text;
        this.controls.push(text);
      });
      linkSetting.addButton((button) => {
        button
          .setButtonText(t("sharing.copyLink"))
          .setDisabled(this.busy)
          .onClick(() => {
            void this.copyInviteLink(fallbackLink.url, linkInput);
          });
        this.controls.push(button);
      });
    }
  }

  private async copyInviteLink(url: string, input: TextComponent): Promise<void> {
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
        new Notice(t("sharing.linkCopied"), 4000);
        return;
      }
    } catch {
      // Fall back to selecting the input when clipboard access is unavailable.
    }
    input.inputEl.focus();
    input.inputEl.select();
    new Notice(t("sharing.linkCopyFailed"), 6000);
  }

  private renderMembersSection(
    parent: HTMLElement,
    organization: SharingOrganization,
    vault: SharingVault,
  ): void {
    const members = organization.members ?? [];
    if (!members.length) return;

    const section = parent.createDiv({ cls: "synch-sharing-section" });
    section.createEl("h4", {
      text: t("sharing.membersHeading"),
      cls: "synch-sharing-section-title",
    });
    const list = section.createDiv({ cls: "synch-sharing-list" });
    for (const member of members) {
      const vaultMember = vault.members.find((item) => item.userId === member.id);
      const label = member.email || member.name || member.id;
      const roleLabel = this.formatRole(member.role);
      const statusLabel = vaultMember ? this.formatVaultStatus(vaultMember.status) : null;
      const setting = new Setting(list)
        .setName(label)
        .setDesc(statusLabel ? `${roleLabel} · ${statusLabel}` : roleLabel);
      setting.settingEl.addClass("synch-sharing-list-row");
      if (this.canRemoveMember(organization.role, member)) {
        setting.addButton((button) => {
          button
            .setButtonText(t("sharing.remove"))
            .setDisabled(this.busy)
            .onClick(() => {
              void this.confirmRemoveMember(button, organization.id, member);
            });
          button.buttonEl.addClass("synch-sharing-danger-action");
          this.controls.push(button);
        });
      }
    }
  }

  private canRemoveMember(actorRole: SharingRole, member: SharingOrganizationMember): boolean {
    if (member.role === "owner" || member.id === this.manager.userId) {
      return false;
    }
    if (actorRole === "owner") {
      return true;
    }
    return actorRole === "admin" && member.role !== "admin";
  }

  private async confirmRemoveMember(
    button: ButtonComponent,
    organizationId: string,
    member: SharingOrganizationMember,
  ): Promise<void> {
    if (this.busy || this.closed) return;
    const memberLabel = member.email || member.name || member.id;
    const confirmed = await openConfirmModal(
      this.app,
      t("sharing.removeConfirm", { member: memberLabel }),
      t("sharing.remove"),
    );
    if (!confirmed || this.closed) return;
    await this.run(button, async () => {
      await this.manager.client.removeMember(organizationId, member.id);
      new Notice(t("sharing.memberRemoved", { member: memberLabel }), 6000);
    });
  }

  private renderPendingInvitationsSection(
    parent: HTMLElement,
    organization: SharingOrganization,
  ): void {
    const pending = (organization.invitations ?? []).filter(
      (invitation) => invitation.status === "pending",
    );
    if (!pending.length) return;

    const section = parent.createDiv({ cls: "synch-sharing-section" });
    section.createEl("h4", {
      text: t("sharing.pendingInvitationsHeading"),
      cls: "synch-sharing-section-title",
    });
    const list = section.createDiv({ cls: "synch-sharing-list" });
    for (const invitation of pending) {
      const roleLabel = this.formatRole(invitation.role ?? "member");
      const setting = new Setting(list).setName(`${invitation.email} · ${roleLabel}`);
      setting.settingEl.addClass("synch-sharing-list-row");
      setting.addButton((button) => {
        button
          .setButtonText(t("sharing.resend"))
          .setDisabled(this.busy)
          .onClick(() =>
            this.run(button, async () => {
              const result = await this.manager.client.resendInvitation(
                organization.id,
                invitation.id,
              );
              if (result.emailSent) {
                if (this.inviteLinks.get(organization.id)?.invitationId === invitation.id) {
                  this.inviteLinks.delete(organization.id);
                }
                new Notice(t("sharing.inviteResent", { email: invitation.email }), 6000);
              } else {
                this.inviteLinks.set(organization.id, {
                  invitationId: result.id,
                  url: result.url,
                });
                new Notice(t("sharing.inviteLinkReady"), 6000);
              }
            }),
          );
        this.controls.push(button);
      });
      setting.addButton((button) => {
        button
          .setButtonText(t("sharing.cancelInvite"))
          .setDisabled(this.busy)
          .onClick(() =>
            this.run(button, async () => {
              await this.manager.client.cancelInvitation(organization.id, invitation.id);
              if (this.inviteLinks.get(organization.id)?.invitationId === invitation.id) {
                this.inviteLinks.delete(organization.id);
              }
              new Notice(t("sharing.inviteCanceled", { email: invitation.email }), 6000);
            }),
          );
        button.buttonEl.addClass("synch-sharing-danger-action");
        this.controls.push(button);
      });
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

  private formatVaultStatus(status: string): string {
    switch (status) {
      case "active":
        return t("sharing.statusActive");
      case "pending_key":
        return t("sharing.statusPendingKey");
      case "revoked":
        return t("sharing.statusRevoked");
      default:
        return status;
    }
  }

  private approvalForm(
    parent: HTMLElement,
    vault: SharingVault,
    request: VaultKeyRequest,
    key?: Uint8Array,
  ): void {
    const member = vault.members.find((member) => member.userId === request.userId);
    const setting = new Setting(parent)
      .setName(`${member?.email ?? request.userId} · ${t("sharing.setup")}`)
      .setDesc(t(key ? "sharing.approveHelp" : "sharing.connectFirst"));
    if (!key) return;
    let code = "";
    setting.addText((text) => {
      labelSettingControl(setting, text.inputEl, { label: t("sharing.code") });
      text
        .setPlaceholder(t("sharing.code"))
        .setDisabled(this.busy)
        .onChange((value) => {
          code = value;
        });
      this.controls.push(text);
    });
    setting.addButton((button) => {
      button
        .setButtonText(t("sharing.approve"))
        .setDisabled(this.busy)
        .onClick(() =>
          this.run(button, async () => {
            await this.manager.approve(request, key, code);
            new Notice(
              t("sharing.approved", {
                member: member?.email ?? request.userId,
                vault: vault.name,
              }),
              6000,
            );
          }),
        );
      this.controls.push(button);
    });
  }
}
