import { App, Modal, Setting, type ButtonComponent } from "obsidian";

import { checkServerHealth, type ServerHealthCheckResult } from "../../adapters/server-health";
import { t } from "../../i18n";
import {
  decryptSetupUriPayload,
  parseSetupUri,
  type ParsedSetupUriPayload,
  type SetupUriProtocolParams,
} from "../../setup-uri/codec";
import { submitOnEnter } from "../keyboard";

export interface ImportedSetupResult {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  remoteVaultKey: Uint8Array;
}

export interface ImportSetupModalOptions {
  currentApiBaseUrl: string;
  initialInput?: string | SetupUriProtocolParams;
  onComplete: (result: ImportedSetupResult) => Promise<void>;
}

export class ImportSetupModal extends Modal {
  private parsed: ParsedSetupUriPayload | null = null;
  private rawUriInput = "";
  private passphrase = "";
  private overwriteConfirmed = false;
  private healthResult: ServerHealthCheckResult | null = null;
  private checkingHealth = false;
  private busy = false;
  private closed = false;
  private bodyEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private healthStatusEl: HTMLElement | null = null;
  private submitButton: ButtonComponent | null = null;

  constructor(
    app: App,
    private readonly options: ImportSetupModalOptions,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("synch-setup-modal");
    this.contentEl.addClass("synch-setup-import");
    this.contentEl.createEl("h2", { text: t("setupUri.importTitle"), cls: "synch-setup-title" });
    this.bodyEl = this.contentEl.createDiv();
    this.errorEl = this.contentEl.createEl("p", { cls: "synch-modal-error" });
    this.errorEl.setAttribute("role", "alert");

    if (this.options.initialInput !== undefined) {
      try {
        this.parsed = parseSetupUri(this.options.initialInput);
        this.renderConfirmStep();
        void this.probeHealth();
        return;
      } catch (error) {
        this.renderPasteStep(error instanceof Error ? error.message : String(error));
        return;
      }
    }

    this.renderPasteStep();
  }

  close(): void {
    if (!this.busy) super.close();
  }

  onClose(): void {
    this.closed = true;
    this.passphrase = "";
    this.contentEl.empty();
  }

  private needsOverwriteConfirmation(): boolean {
    if (!this.parsed) return false;
    return this.parsed.serverUrl !== this.options.currentApiBaseUrl;
  }

  private renderPasteStep(initialError?: string): void {
    this.bodyEl.empty();
    this.healthStatusEl = null;
    this.submitButton = null;
    this.errorEl.setText(initialError ?? "");

    this.bodyEl.createEl("p", { text: t("setupUri.importDesc"), cls: "synch-setup-intro" });

    const continueAction = (): void => {
      this.errorEl.setText("");
      try {
        this.parsed = parseSetupUri(this.rawUriInput);
        this.overwriteConfirmed = false;
        this.healthResult = null;
        this.renderConfirmStep();
        void this.probeHealth();
      } catch (error) {
        this.errorEl.setText(error instanceof Error ? error.message : String(error));
      }
    };

    const uriRow = new Setting(this.bodyEl).setName(t("setupUri.importInputLabel"));
    uriRow.settingEl.addClass("synch-setup-uri-input-row");
    uriRow.addText((text) => {
      text
        .setPlaceholder(t("setupUri.importInputPlaceholder"))
        .setValue(this.rawUriInput)
        .onChange((value) => {
          this.rawUriInput = value;
          this.errorEl.setText("");
        });
      submitOnEnter(text.inputEl, continueAction);
    });

    const actions = new Setting(this.bodyEl);
    actions.settingEl.addClass("synch-setup-actions");
    actions
      .addButton((button) => {
        button.setButtonText(t("cancel")).onClick(() => this.close());
      })
      .addButton((button) => {
        button.setButtonText(t("setupUri.importContinue")).setCta().onClick(continueAction);
      });
  }

  private renderConfirmStep(): void {
    if (!this.parsed) return;
    this.bodyEl.empty();
    this.errorEl.setText("");

    this.bodyEl.createEl("p", { text: t("setupUri.importIntro"), cls: "synch-setup-intro" });

    const summary = this.bodyEl.createDiv({ cls: "synch-setup-summary" });
    const serverRow = summary.createDiv({ cls: "synch-setup-summary-row" });
    serverRow.createSpan({ text: t("server.heading"), cls: "synch-setup-summary-label" });
    serverRow.createSpan({
      text: this.parsed.serverUrl,
      cls: "synch-setup-summary-value synch-setup-mono",
    });

    summary.createDiv({ cls: "synch-setup-summary-divider" });

    const statusRow = summary.createDiv({ cls: "synch-setup-summary-row" });
    statusRow.createSpan({
      text: this.parsed.serverHost,
      cls: "synch-setup-summary-label synch-setup-mono",
    });
    this.healthStatusEl = statusRow.createSpan({
      text: t("setupUri.checkingServer"),
      cls: "synch-setup-summary-value",
    });

    summary.createDiv({ cls: "synch-setup-summary-divider" });

    const vaultRow = summary.createDiv({ cls: "synch-setup-summary-row" });
    vaultRow.createSpan({ text: t("vault.setting"), cls: "synch-setup-summary-label" });
    vaultRow.createSpan({ text: this.parsed.vaultName, cls: "synch-setup-summary-value" });

    if (this.needsOverwriteConfirmation()) {
      const confirmRow = new Setting(this.bodyEl)
        .setName(t("setupUri.importOverwriteConfirm", { host: this.parsed.serverHost }))
        .setDesc(t("setupUri.importCurrentServer", { url: this.options.currentApiBaseUrl }));
      confirmRow.addToggle((toggle) => {
        toggle.setValue(this.overwriteConfirmed).onChange((value) => {
          this.overwriteConfirmed = value;
          this.updateSubmitState();
        });
      });
    }

    const passphraseRow = new Setting(this.bodyEl).setName(t("setupUri.passphraseLabel"));
    passphraseRow.addText((text) => {
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "off";
      text.inputEl.setAttribute("aria-label", t("setupUri.passphraseLabel"));
      text
        .setPlaceholder(t("setupUri.importPassphrasePlaceholder"))
        .setValue(this.passphrase)
        .onChange((value) => {
          this.passphrase = value;
          if (this.healthResult?.ok) {
            this.errorEl.setText("");
          }
          this.updateSubmitState();
        });
      submitOnEnter(text.inputEl, () => {
        void this.handleSubmit();
      });
    });

    const actions = new Setting(this.bodyEl);
    actions.settingEl.addClass("synch-setup-actions");
    actions
      .addButton((button) => {
        button.setButtonText(t("setupUri.retryHealth")).onClick(() => this.probeHealth());
      })
      .addButton((button) => {
        button.setButtonText(t("cancel")).onClick(() => this.close());
      })
      .addButton((button) => {
        this.submitButton = button;
        button
          .setButtonText(t("setupUri.importSubmit"))
          .setCta()
          .onClick(() => this.handleSubmit());
      });

    this.updateSubmitState();
  }

  private async probeHealth(): Promise<void> {
    if (!this.parsed || this.checkingHealth || this.closed) return;
    this.checkingHealth = true;
    this.healthResult = null;
    this.errorEl.setText("");
    this.healthStatusEl?.setText(t("setupUri.checkingServer"));
    this.updateSubmitState();

    const result = await checkServerHealth(this.parsed.serverUrl);
    this.checkingHealth = false;
    if (this.closed) return;

    this.healthResult = result;
    if (result.ok) {
      this.healthStatusEl?.setText(t("setupUri.serverVerified", { version: result.version }));
    } else {
      this.healthStatusEl?.setText(t("server.versionUnknown"));
      this.errorEl.setText(result.message);
    }
    this.updateSubmitState();
  }

  private canSubmit(): boolean {
    if (this.busy || this.checkingHealth || !this.parsed) return false;
    if (!this.healthResult?.ok) return false;
    if (this.needsOverwriteConfirmation() && !this.overwriteConfirmed) return false;
    return this.passphrase.length > 0;
  }

  private updateSubmitState(): void {
    this.submitButton?.setDisabled(!this.canSubmit());
  }

  private async handleSubmit(): Promise<void> {
    if (!this.parsed || !this.canSubmit() || this.closed) return;
    this.busy = true;
    this.errorEl.setText("");
    this.updateSubmitState();

    let remoteVaultKey: Uint8Array | null = null;
    try {
      remoteVaultKey = await decryptSetupUriPayload(this.parsed, this.passphrase);
      if (this.closed) {
        remoteVaultKey.fill(0);
        return;
      }

      await this.options.onComplete({
        serverUrl: this.parsed.serverUrl,
        vaultId: this.parsed.vaultId,
        vaultName: this.parsed.vaultName,
        remoteVaultKey,
      });
      this.busy = false;
      this.close();
    } catch (error) {
      remoteVaultKey?.fill(0);
      this.busy = false;
      if (!this.closed) {
        this.errorEl.setText(error instanceof Error ? error.message : String(error));
        this.updateSubmitState();
      }
    }
  }
}
