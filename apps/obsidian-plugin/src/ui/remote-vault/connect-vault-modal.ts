import { App, Modal, Setting, setIcon, type ButtonComponent } from "obsidian";
import { t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { submitOnEnter } from "../keyboard";
import { focusScreenEntry, isFocusInside } from "../focus";
import { LiveRegionAnnouncer } from "../live-region";
import { ConnectVaultFlow, type ConnectableVault } from "./connect-vault-flow";
import { addPasswordRevealToggle } from "./password-field";
import { createPasswordRulesChecklist } from "./password-ui";

export function openConnectVaultModal(
  app: App,
  flow: ConnectVaultFlow,
  preferredVaultId: string | null,
  onCreateVault?: () => void,
): Promise<boolean> {
  return new ConnectVaultModal(app, flow, preferredVaultId, onCreateVault).openAndWait();
}

export class ConnectVaultModal extends Modal {
  private resolve: ((connected: boolean) => void) | null = null;
  private connected = false;
  private createRequested = false;
  private busy = false;
  private closed = false;
  private controls: Array<{ button: ButtonComponent; isDisabled?: () => boolean }> = [];
  private errorRegion!: FormErrorRegion;
  private bodyEl!: HTMLElement;
  private selectedId: string | null = null;
  private recovering = false;
  private screenTransitionPending = false;
  private hadFocusBeforeTransition = false;
  private announcer: LiveRegionAnnouncer | null = null;

  constructor(
    app: App,
    private readonly flow: ConnectVaultFlow,
    private readonly preferredId: string | null,
    private readonly onCreateVault?: () => void,
  ) {
    super(app);
  }

  openAndWait(): Promise<boolean> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  onOpen(): void {
    this.modalEl.addClass("synch-connect-modal");
    this.contentEl.addClass("synch-connect");
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.modalEl);
    this.bodyEl = this.contentEl.createDiv();
    this.errorRegion = createFormErrorRegion(this.contentEl, { cls: "synch-modal-error" });
    this.title(t("vault.choose"));
    const loading = this.bodyEl.createEl("p", { text: t("loading"), cls: "synch-connect-hint" });
    void this.run(() => this.refresh()).finally(() => loading.remove());
  }

  close(): void {
    if (!this.busy) super.close();
  }

  onClose(): void {
    this.closed = true;
    this.announcer?.destroy();
    this.announcer = null;
    this.contentEl.empty();
    if (this.createRequested) {
      this.onCreateVault?.();
    }
    this.resolve?.(this.connected);
    this.resolve = null;
  }

  private row(cls: string, parent = this.bodyEl): Setting {
    const row = new Setting(parent);
    row.settingEl.addClass(cls);
    return row;
  }

  private addButton(
    setting: Setting,
    label: string,
    action: () => Promise<void> | void,
    cta = false,
    isDisabled?: () => boolean,
  ): ButtonComponent {
    let control!: ButtonComponent;
    setting.addButton((button) => {
      button
        .setButtonText(label)
        .setDisabled(this.busy || (isDisabled?.() ?? false))
        .onClick(() => this.run(action, button));
      if (cta) button.setCta();
      this.controls.push({ button, isDisabled });
      control = button;
    });
    return control;
  }

  private primary(
    label: string,
    action: () => Promise<void> | void,
    isDisabled?: () => boolean,
  ): ButtonComponent {
    return this.addButton(this.row("synch-connect-primary"), label, action, true, isDisabled);
  }

  private syncControlDisabledState(): void {
    this.controls.forEach(({ button, isDisabled }) => {
      button.setDisabled(this.busy || (isDisabled?.() ?? false));
    });
  }

  private hasModalFocus(): boolean {
    return isFocusInside(this.modalEl) || isFocusInside(this.contentEl);
  }

  private finishScreenTransition(): void {
    if (!this.screenTransitionPending) return;
    const shouldFocus = this.hadFocusBeforeTransition;
    this.screenTransitionPending = false;
    this.hadFocusBeforeTransition = false;
    if (shouldFocus) {
      focusScreenEntry(this.bodyEl);
    }
  }

  private resetScreen(): void {
    if (!this.busy) {
      this.hadFocusBeforeTransition = this.hasModalFocus();
    }
    this.screenTransitionPending = true;
    this.controls = [];
    this.bodyEl.empty();
  }

  private title(title: string, description?: string): void {
    const heading = this.bodyEl.createEl("h2", { text: title });
    heading.setAttribute("tabindex", "-1");
    if (description) this.bodyEl.createEl("p", { text: description, cls: "synch-connect-hint" });
  }

  private async run(action: () => Promise<void> | void, button?: ButtonComponent): Promise<void> {
    if (this.busy || this.closed) return;
    this.hadFocusBeforeTransition = this.hasModalFocus();
    this.screenTransitionPending = false;
    this.busy = true;
    if (button) button.buttonEl.ariaBusy = "true";
    this.errorRegion.setError(null);
    this.syncControlDisabledState();
    try {
      this.flow.assertCurrentAccount();
      await action();
    } catch (error) {
      this.errorRegion.setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (button) button.buttonEl.ariaBusy = "false";
      this.busy = false;
      this.syncControlDisabledState();
      if (this.connected || this.createRequested) {
        this.close();
      } else if (!this.closed) {
        this.finishScreenTransition();
      }
    }
  }

  private async refresh(): Promise<void> {
    const items = await this.flow.list();
    if (this.selectedId === null) {
      this.renderList(items);
      return;
    }
    const selected = items.find((item) => item.vault.id === this.selectedId);
    if (!selected) {
      this.selectedId = null;
      this.renderList(items);
      throw new Error(t("vault.remoteAccessUnavailable"));
    }
    await this.renderAccess(selected);
  }

  private renderList(items: ConnectableVault[]): void {
    this.resetScreen();
    this.title(t("vault.choose"));
    for (const owned of [true, false]) {
      const group = items.filter((item) => item.vault.personal === owned);
      if (!group.length) continue;
      this.bodyEl.createEl("h3", {
        text: t(owned ? "vault.yourVaults" : "vault.sharedWithYou"),
        cls: "synch-connect-group",
      });
      // A previous connection affects ordering only; the user always chooses.
      group.sort(
        (a, b) => Number(b.vault.id === this.preferredId) - Number(a.vault.id === this.preferredId),
      );
      for (const item of group) {
        const button = this.addButton(
          this.row("synch-connect-choice"),
          item.vault.name,
          async () => {
            this.selectedId = item.vault.id;
            await this.refresh();
          },
        );
        const el = button.buttonEl;
        el.empty();
        const icon = el.createSpan({ cls: "synch-connect-vault-icon" });
        setIcon(icon, owned ? "vault" : "users");
        icon.setAttribute("aria-hidden", "true");
        const text = el.createSpan({ cls: "synch-connect-choice-text" });
        text.createSpan({ text: item.vault.name });
        if (item.organizationName)
          text.createSpan({ text: item.organizationName, cls: "synch-connect-choice-meta" });
        const arrow = el.createSpan({ cls: "synch-connect-chevron" });
        setIcon(arrow, "chevron-right");
        arrow.setAttribute("aria-hidden", "true");
      }
    }
    if (!items.length) {
      this.bodyEl.createEl("p", { text: t("vault.noVaults"), cls: "synch-connect-hint" });
      if (this.onCreateVault) {
        this.primary(t("vault.create"), () => {
          this.createRequested = true;
        });
      }
    }
    if (!this.busy) {
      this.finishScreenTransition();
    }
  }

  private async renderAccess(item: ConnectableVault): Promise<void> {
    this.resetScreen();
    try {
      this.addButton(this.row("synch-connect-back"), t("vault.allVaults"), async () => {
        this.selectedId = null;
        this.recovering = false;
        await this.refresh();
      });
      if (item.organizationName)
        this.bodyEl.createEl("p", { text: item.organizationName, cls: "synch-connect-eyebrow" });
      this.title(item.vault.name);
      const blocked = await this.flow.blockingReason(item);
      this.flow.assertCurrentAccount();
      if (blocked) {
        this.bodyEl.createEl("p", { text: blocked, cls: "synch-connect-notice" });
        return;
      }
      const showMergeWarning = await this.flow.needsMergeWarning(item);
      this.flow.assertCurrentAccount();
      const { vault } = item;
      const canRecoverWithAdmin = item.sharingEnabled && item.hasOtherAdmin;
      if (vault.status === "active" && (!this.recovering || !canRecoverWithAdmin)) {
        this.passwordForm(vault.id, false, showMergeWarning);
        if (canRecoverWithAdmin) {
          this.addButton(this.row("synch-connect-secondary"), t("sharing.recovery"), async () => {
            this.recovering = true;
            await this.refresh();
          });
        } else {
          this.bodyEl.createEl("p", {
            text: t(item.sharingEnabled ? "vault.recoveryUnavailableSolo" : "vault.recoveryUnavailablePlan"),
            cls: "synch-connect-notice",
          });
        }
        return;
      }
      if (vault.status === "active") {
        this.addButton(this.row("synch-connect-secondary"), t("vault.usePassword"), async () => {
          this.recovering = false;
          await this.refresh();
        });
      }
      if (!item.sharingEnabled) {
        this.bodyEl.createEl("p", { text: t("sharing.suspended"), cls: "synch-connect-notice" });
        return;
      }
      let request;
      try {
        request = await this.flow.localRequest(vault.id);
      } catch (error) {
        this.renderRestart(vault.id);
        throw error;
      }
      if (request && request.status !== "canceled" && request.expiresAt > Date.now()) {
        if (request.status === "approved" || request.status === "completed") {
          this.bodyEl.createEl("p", { text: t("vault.accessApproved"), cls: "synch-connect-hint" });
          this.passwordForm(vault.id, true, showMergeWarning);
          return;
        }
        this.bodyEl.createEl("h3", { text: t("sharing.waiting"), cls: "synch-connect-status" });
        this.bodyEl.createEl("p", { text: t("sharing.yourCode"), cls: "synch-connect-hint" });
        const code = await this.flow.verificationCode(vault.id);
        this.bodyEl.createEl("code", { text: code, cls: "synch-connect-code" });
        this.addButton(this.row("synch-connect-secondary"), t("vault.copyCode"), async () => {
          try {
            await navigator.clipboard.writeText(code);
            this.announcer?.polite(t("vault.codeCopied"), { repeat: true });
          } catch {
            this.announcer?.assertive(t("vault.codeCopyFailed"), { repeat: true });
          }
        });
        this.primary(t("vault.checkApproval"), () => this.refresh());
        const help = this.bodyEl.createEl("details", { cls: "synch-connect-help" });
        help.createEl("summary", { text: t("vault.requestHelp") });
        this.renderRestart(vault.id, help);
        return;
      }
      if (request) {
        this.renderRestart(vault.id);
        return;
      }
      this.bodyEl.createEl("p", { text: t("sharing.requestHelp"), cls: "synch-connect-hint" });
      this.primary(t("sharing.request"), async () => {
        await this.flow.request(vault.id);
        await this.refresh();
      });
    } finally {
      if (!this.busy) {
        this.finishScreenTransition();
      }
    }
  }

  private renderRestart(vaultId: string, parent = this.bodyEl): void {
    parent.createEl("p", { text: t("sharing.restartHelp"), cls: "synch-connect-hint" });
    this.addButton(this.row("synch-connect-secondary", parent), t("sharing.restart"), async () => {
      await this.flow.request(vaultId, true);
      await this.refresh();
    });
  }

  private passwordForm(
    vaultId: string,
    enrollment: boolean,
    requireMergeConfirmation = false,
  ): void {
    let password = "";
    let confirmation = "";
    let mergeConfirmed = !requireMergeConfirmation;
    let submitButton: ButtonComponent;
    const submit = async (): Promise<void> => {
      if (requireMergeConfirmation && !mergeConfirmed) return;
      await this.flow.connect(vaultId, password, enrollment ? confirmation : undefined);
      this.connected = true;
    };
    if (requireMergeConfirmation) {
      const warning = this.bodyEl.createDiv({ cls: "synch-connect-warning" });
      const warningIcon = warning.createSpan({ cls: "synch-connect-warning-icon" });
      setIcon(warningIcon, "triangle-alert");
      warningIcon.setAttribute("aria-hidden", "true");
      warning.createEl("p", {
        text: t("vault.nonEmptyPersonalWarning"),
        cls: "synch-connect-warning-text",
      });

      this.row("synch-connect-confirm")
        .setName(t("vault.nonEmptyPersonalConfirm"))
        .addToggle((toggle) => {
          toggle.setValue(false).onChange((value) => {
            mergeConfirmed = value;
            this.syncControlDisabledState();
          });
        });
    }
    let checklist: ReturnType<typeof createPasswordRulesChecklist> | null = null;
    let passwordInputEl!: HTMLInputElement;
    const passwordRow = this.row("synch-connect-field").setName(
      t(enrollment ? "sharing.setPassword" : "vault.password"),
    );
    passwordRow.addText((text) => {
      passwordInputEl = text.inputEl;
      text.inputEl.type = "password";
      text.inputEl.autocomplete = enrollment ? "new-password" : "current-password";
      labelSettingControl(passwordRow, text.inputEl);
      this.errorRegion.linkControl(text.inputEl);
      text.setPlaceholder(t("vault.passwordPlaceholder")).onChange((value) => {
        password = value;
        checklist?.update(value);
      });
      submitOnEnter(text.inputEl, () => submitButton.buttonEl.click());
    });
    addPasswordRevealToggle(passwordRow, passwordInputEl);
    if (enrollment) {
      checklist = createPasswordRulesChecklist(this.bodyEl);
      let confirmInputEl!: HTMLInputElement;
      const confirmRow = this.row("synch-connect-field").setName(t("vault.confirmPassword"));
      confirmRow.addText((text) => {
        confirmInputEl = text.inputEl;
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "new-password";
        labelSettingControl(confirmRow, text.inputEl);
        this.errorRegion.linkControl(text.inputEl);
        text.setPlaceholder(t("vault.passwordConfirmPlaceholder")).onChange((value) => {
          confirmation = value;
        });
        submitOnEnter(text.inputEl, () => submitButton.buttonEl.click());
      });
      addPasswordRevealToggle(confirmRow, confirmInputEl);
    }
    submitButton = this.primary(
      t(enrollment ? "vault.saveAndConnect" : "vault.connect"),
      submit,
      () => requireMergeConfirmation && !mergeConfirmed,
    );
  }
}
