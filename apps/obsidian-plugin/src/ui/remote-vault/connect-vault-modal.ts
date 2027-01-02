import { App, ConfirmationModal, Setting, setIcon, type ButtonComponent } from "obsidian";
import { t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { copyToClipboard } from "../clipboard";
import { submitOnEnter } from "../keyboard";
import { LiveRegionAnnouncer } from "../live-region";
import { focusScreenEntry, isFocusInside } from "../focus";
import { ConnectVaultFlow, type ConnectableVault } from "./connect-vault-flow";
import {
  addPasswordRevealToggle,
  createPasswordRulesChecklist,
} from "./password-field";

export function openConnectVaultModal(
  app: App,
  flow: ConnectVaultFlow,
  preferredVaultId: string | null,
  onCreateVault?: () => void,
): Promise<boolean> {
  return new ConnectVaultModal(app, flow, preferredVaultId, onCreateVault).openAndWait();
}

export class ConnectVaultModal extends ConfirmationModal {
  private resolve: ((connected: boolean) => void) | null = null;
  private connected = false;
  private createRequested = false;
  private busy = false;
  private closed = false;
  private controls: ButtonComponent[] = [];
  private errorRegion!: FormErrorRegion;
  private bodyEl!: HTMLElement;
  private selectedId: string | null = null;
  private announcer: LiveRegionAnnouncer | null = null;
  private screenTransitionPending = false;
  private hadFocusBeforeTransition = false;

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
    this.buttonContainerEl.addClass("synch-connect-actions");
    this.buttonContainerEl.hidden = true;
    this.titleEl.setAttribute("tabindex", "-1");
    this.titleEl.setAttribute("data-synch-focus-entry", "");
    this.contentEl.addClass("synch-connect");
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.modalEl);
    this.bodyEl = this.contentEl.createDiv();
    this.errorRegion = createFormErrorRegion(this.contentEl, { cls: "synch-modal-error" });
    this.setTitle(t("vault.choose"));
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

  private addRowButton(setting: Setting, label: string, action: () => Promise<void> | void): ButtonComponent {
    let control!: ButtonComponent;
    setting.addButton((button) => {
      button.setButtonText(label).setDisabled(this.busy).onClick(() => this.run(action, button));
      this.controls.push(button);
      control = button;
    });
    return control;
  }

  private addFooterButton(
    label: string,
    action: () => Promise<void> | void,
    kind: "primary" | "back" = "primary",
  ): ButtonComponent {
    let control!: ButtonComponent;
    this.buttonContainerEl.hidden = false;
    this.addButton((button) => {
      button.setButtonText(label);
      if (kind === "back") {
        button.setSecondary();
        const icon = button.buttonEl.createSpan({ prepend: true, cls: "synch-connect-back-icon" });
        icon.setAttribute("aria-hidden", "true");
        setIcon(icon, "arrow-left");
      } else {
        button.setCta();
      }
      button.setDisabled(this.busy).onClick(async () => {
        await this.run(action, button);
        return true;
      });
      this.controls.push(button);
      control = button;
    });
    return control;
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
      focusScreenEntry(this.modalEl);
    }
  }

  private resetScreen(): void {
    if (!this.busy) {
      this.hadFocusBeforeTransition = this.hasModalFocus();
    }
    this.screenTransitionPending = true;
    this.controls = [];
    this.bodyEl.empty();
    this.buttonContainerEl.empty();
    this.buttonContainerEl.hidden = true;
  }

  private async run(action: () => Promise<void> | void, button?: ButtonComponent): Promise<void> {
    if (this.busy || this.closed) return;
    this.hadFocusBeforeTransition = this.hasModalFocus();
    this.screenTransitionPending = false;
    this.busy = true;
    if (button) button.buttonEl.ariaBusy = "true";
    this.errorRegion.setError(null);
    for (const control of this.controls) control.setDisabled(this.busy);
    try {
      this.flow.assertCurrentAccount();
      await action();
    } catch (error) {
      this.errorRegion.setError(error instanceof Error ? error.message : String(error));
    } finally {
      if (button) button.buttonEl.ariaBusy = "false";
      this.busy = false;
      for (const control of this.controls) control.setDisabled(this.busy);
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
    this.setTitle(t("vault.choose"));
    for (const owned of [true, false]) {
      const group = items.filter((item) => (item.vault.personal) === owned);
      if (!group.length) continue;
      this.bodyEl.createEl("h3", { text: t(owned ? "vault.yourVaults" : "vault.sharedWithYou"), cls: "synch-connect-group" });
      // A previous connection affects ordering only; the user always chooses.
      group.sort((a, b) => Number(b.vault.id === this.preferredId) - Number(a.vault.id === this.preferredId));
      for (const item of group) {
        const button = this.addRowButton(this.row("synch-connect-choice"), item.vault.name, async () => {
          this.selectedId = item.vault.id;
          await this.refresh();
        });
        const el = button.buttonEl;
        el.empty();
        const icon = el.createSpan({ cls: "synch-connect-vault-icon" });
        setIcon(icon, owned ? "vault" : "users");
        icon.setAttribute("aria-hidden", "true");
        const text = el.createSpan({ cls: "synch-connect-choice-text" });
        text.createSpan({ text: item.vault.name });
        if (item.organizationName) text.createSpan({ text: item.organizationName, cls: "synch-connect-choice-meta" });
        const arrow = el.createSpan({ cls: "synch-connect-chevron" });
        setIcon(arrow, "chevron-right");
        arrow.setAttribute("aria-hidden", "true");
      }
    }
    if (!items.length) {
      this.bodyEl.createEl("p", { text: t("vault.noVaults"), cls: "synch-connect-hint" });
      if (this.onCreateVault) {
        this.addFooterButton(t("vault.create"), () => {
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
      this.addFooterButton(t("vault.allVaults"), async () => {
        this.selectedId = null;
        await this.refresh();
      }, "back");
      if (item.organizationName) this.bodyEl.createEl("p", { text: item.organizationName, cls: "synch-connect-eyebrow" });
      this.setTitle(item.vault.name);
      const blocked = await this.flow.blockingReason(item);
      this.flow.assertCurrentAccount();
      if (blocked) {
        this.bodyEl.createEl("p", { text: blocked, cls: "synch-connect-notice" });
        return;
      }
      const showMergeWarning = await this.flow.needsMergeWarning(item);
      this.flow.assertCurrentAccount();
      const { vault } = item;
      if (vault.status === "active") {
        this.passwordForm(vault.id, false, showMergeWarning);
        return;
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
        this.addRowButton(this.row("synch-connect-secondary"), t("vault.copyCode"), async () => {
          await this.copyVerificationCode(code);
        });
        this.addFooterButton(t("vault.checkApproval"), () => this.refresh());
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
      this.addFooterButton(t("sharing.request"), async () => {
        await this.flow.request(vault.id);
        await this.refresh();
      });
    } finally {
      if (!this.busy) {
        this.finishScreenTransition();
      }
    }
  }

  private async copyVerificationCode(code: string): Promise<void> {
    const messages = { copied: t("vault.codeCopied"), copyFailed: t("vault.codeCopyFailed") };
    if (await copyToClipboard(code, messages)) {
      this.announcer?.polite(messages.copied, { repeat: true });
    } else {
      this.errorRegion.setError(messages.copyFailed);
    }
  }

  private renderRestart(vaultId: string, parent = this.bodyEl): void {
    parent.createEl("p", { text: t("sharing.restartHelp"), cls: "synch-connect-hint" });
    this.addRowButton(this.row("synch-connect-secondary", parent), t("sharing.restart"), async () => {
      await this.flow.request(vaultId, true);
      await this.refresh();
    });
  }

  private passwordForm(vaultId: string, enrollment: boolean, showMergeWarning: boolean): void {
    let password = "";
    let confirmation = "";
    let submitButton: ButtonComponent;
    const submit = async (): Promise<void> => {
      await this.flow.connect(vaultId, password, enrollment ? confirmation : undefined);
      this.connected = true;
    };
    if (showMergeWarning) {
      const warning = this.bodyEl.createDiv({ cls: "synch-connect-warning" });
      const warningIcon = warning.createSpan({ cls: "synch-connect-warning-icon" });
      setIcon(warningIcon, "triangle-alert");
      warningIcon.setAttribute("aria-hidden", "true");
      warning.createEl("p", { text: t("vault.nonEmptyPersonalWarning"), cls: "synch-connect-warning-text" });
    }
    let checklist: ReturnType<typeof createPasswordRulesChecklist> | null = null;
    let passwordInputEl!: HTMLInputElement;
    const passwordRow = this.row("synch-connect-field")
      .setName(t(enrollment ? "sharing.setPassword" : "vault.password"));
    passwordRow.addText((text) => {
      passwordInputEl = text.inputEl;
      text.inputEl.type = "password";
      text.inputEl.autocomplete = enrollment ? "new-password" : "current-password";
      labelSettingControl(passwordRow, text.inputEl);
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
      const confirmRow = this.row("synch-connect-field")
        .setName(t("vault.confirmPassword"));
      confirmRow.addText((text) => {
        confirmInputEl = text.inputEl;
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "new-password";
        labelSettingControl(confirmRow, text.inputEl);
        text.setPlaceholder(t("vault.passwordConfirmPlaceholder")).onChange((value) => { confirmation = value; });
        submitOnEnter(text.inputEl, () => submitButton.buttonEl.click());
      });
      addPasswordRevealToggle(confirmRow, confirmInputEl);
    }
    submitButton = this.addFooterButton(
      t(enrollment ? "vault.saveAndConnect" : "vault.connect"),
      submit,
    );
  }
}
