import {
  App,
  Modal,
  Notice,
  Setting,
  setIcon,
  type ButtonComponent,
  type TextComponent,
} from "obsidian";

import { checkServerHealth } from "../../adapters/server-health";
import { t } from "../../i18n";
import { createEncryptedSetupUri, generateTransferPassphrase } from "../../setup-uri/codec";
import { renderQrCodeSvg } from "../../setup-uri/qr-code";
import { submitOnEnter } from "../keyboard";

export interface ExportSetupModalInput {
  serverUrl: string;
  vaultId: string;
  vaultName: string;
  remoteVaultKey: Uint8Array;
}

export class ExportSetupModal extends Modal {
  private passphrase = "";
  private generatedUri: string | null = null;
  private busy = false;
  private closed = false;
  private passphraseInput: TextComponent | null = null;
  private generateButton: ButtonComponent | null = null;
  private copyButton: ButtonComponent | null = null;
  private qrContainerEl!: HTMLElement;
  private uriPreviewEl!: HTMLElement;
  private errorEl!: HTMLElement;
  private serverValueEl!: HTMLElement;

  constructor(
    app: App,
    private readonly input: ExportSetupModalInput,
  ) {
    super(app);
  }

  onOpen(): void {
    this.modalEl.addClass("synch-setup-modal");
    this.contentEl.addClass("synch-setup-export");

    this.contentEl.createEl("h2", { text: t("setupUri.export"), cls: "synch-setup-title" });

    const grid = this.contentEl.createDiv({ cls: "synch-setup-grid" });
    const left = grid.createDiv({ cls: "synch-setup-col-left" });
    const right = grid.createDiv({ cls: "synch-setup-col-right" });

    left.createEl("p", { text: t("setupUri.exportDesc"), cls: "synch-setup-intro" });

    // Compact read-only summary card.
    const summary = left.createDiv({ cls: "synch-setup-summary" });
    const serverRow = summary.createDiv({ cls: "synch-setup-summary-row" });
    serverRow.createSpan({ text: t("server.heading"), cls: "synch-setup-summary-label" });
    this.serverValueEl = serverRow.createSpan({
      text: this.input.serverUrl,
      cls: "synch-setup-summary-value synch-setup-mono",
    });

    summary.createDiv({ cls: "synch-setup-summary-divider" });

    const vaultRow = summary.createDiv({ cls: "synch-setup-summary-row" });
    vaultRow.createSpan({ text: t("vault.setting"), cls: "synch-setup-summary-label" });
    vaultRow.createSpan({ text: this.input.vaultName, cls: "synch-setup-summary-value" });

    // Transfer passphrase field + Generate button.
    const passphraseRow = new Setting(left).setName(t("setupUri.passphraseLabel"));
    passphraseRow.settingEl.addClass("synch-setup-passphrase-row");
    passphraseRow
      .addText((text) => {
        this.passphraseInput = text;
        text.inputEl.type = "password";
        text.inputEl.autocomplete = "off";
        text.inputEl.setAttribute("aria-label", t("setupUri.passphraseLabel"));
        text.setPlaceholder(t("setupUri.passphrasePlaceholder"));
        text.onChange((value) => {
          this.passphrase = value;
          this.errorEl.setText("");
        });
        submitOnEnter(text.inputEl, () => {
          void this.handleGenerate();
        });
      })
      .addButton((button) => {
        this.generateButton = button;
        button.setButtonText(t("setupUri.generate")).onClick(() => this.handleGenerate());
      });

    this.errorEl = left.createEl("p", { cls: "synch-modal-error" });
    this.errorEl.setAttribute("role", "alert");

    // Subtle security note.
    const note = left.createDiv({ cls: "synch-setup-security-note" });
    const noteIcon = note.createSpan({ cls: "synch-setup-security-icon" });
    setIcon(noteIcon, "shield-check");
    noteIcon.setAttribute("aria-hidden", "true");
    note.createEl("p", { text: t("setupUri.securityNote") });

    // Right column: high-contrast QR card, URI preview, actions.
    this.qrContainerEl = right.createDiv({ cls: "synch-setup-qr-card" });
    this.qrContainerEl.createEl("p", {
      text: t("setupUri.qrPlaceholder"),
      cls: "synch-setup-qr-placeholder",
    });

    const previewBox = right.createDiv({ cls: "synch-setup-uri-preview" });
    this.uriPreviewEl = previewBox.createEl("code", {
      text: "obsidian://synch-setup?v=1&payload=...",
      cls: "synch-setup-mono",
    });

    const actions = new Setting(right);
    actions.settingEl.addClass("synch-setup-actions");
    actions
      .addButton((button) => {
        this.copyButton = button;
        button
          .setButtonText(t("setupUri.copyUri"))
          .setCta()
          .setDisabled(true)
          .onClick(() => this.handleCopy());
      })
      .addButton((button) => {
        button.setButtonText(t("done")).onClick(() => this.close());
      });

    void this.verifyServerHealth();
  }

  onClose(): void {
    this.closed = true;
    this.passphrase = "";
    this.generatedUri = null;
    this.contentEl.empty();
  }

  private async verifyServerHealth(): Promise<void> {
    const result = await checkServerHealth(this.input.serverUrl);
    if (this.closed) return;
    if (result.ok) {
      this.serverValueEl.setText(`${this.input.serverUrl} · ${t("server.verified")}`);
    }
  }

  private async handleGenerate(): Promise<void> {
    if (this.busy || this.closed) return;
    this.busy = true;
    this.errorEl.setText("");
    this.generateButton?.setDisabled(true);
    this.copyButton?.setDisabled(true);

    try {
      if (!this.passphrase.trim()) {
        this.passphrase = generateTransferPassphrase();
        if (this.passphraseInput) {
          this.passphraseInput.inputEl.type = "text";
          this.passphraseInput.setValue(this.passphrase);
        }
      }

      const uri = await createEncryptedSetupUri({
        serverUrl: this.input.serverUrl,
        vaultId: this.input.vaultId,
        vaultName: this.input.vaultName,
        remoteVaultKey: this.input.remoteVaultKey,
        transferPassphrase: this.passphrase,
      });
      if (this.closed) return;

      this.generatedUri = uri;
      this.uriPreviewEl.setText(uri);
      this.qrContainerEl.addClass("is-ready");
      renderQrCodeSvg(this.qrContainerEl, uri, t("setupUri.qrAlt"));
      this.copyButton?.setDisabled(false);
    } catch (error) {
      if (this.closed) return;
      this.errorEl.setText(error instanceof Error ? error.message : String(error));
    } finally {
      this.busy = false;
      if (!this.closed) {
        this.generateButton?.setDisabled(false);
        this.copyButton?.setDisabled(this.generatedUri === null);
      }
    }
  }

  private async handleCopy(): Promise<void> {
    if (!this.generatedUri) return;
    try {
      await navigator.clipboard.writeText(this.generatedUri);
      this.copyButton?.setButtonText(t("setupUri.copied"));
      new Notice(t("setupUri.copiedNotice"));
    } catch {
      new Notice(t("setupUri.copyFailed"));
    }
  }
}
