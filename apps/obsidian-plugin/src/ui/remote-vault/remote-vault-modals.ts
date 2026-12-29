import { App, ConfirmationModal, Setting, type BaseComponent, type ButtonComponent } from "obsidian";

import { formatSynchErrorNotice } from "../../app/status/error-notices";
import { openExternalUrl } from "../../adapters/external-browser";
import { formatVaultPasswordValidationError, t } from "../../i18n";
import {
  createFormErrorRegion,
  labelSettingControl,
  type FormErrorRegion,
} from "../accessible-form";
import { submitOnEnter } from "../keyboard";
import {
  addPasswordRevealToggle,
  createPasswordRecoveryWarning,
  createPasswordRulesChecklist,
} from "./password-field";
import {
  VaultCreationUnconfirmedError,
  type CreateRemoteVaultInput,
} from "@synch/sync-client/remote";
import { validateVaultPassword } from "@synch/vault-crypto";

import type { RemoteVaultPort } from "./ports";

type CreationActions = Pick<RemoteVaultPort, "createRemoteVault" | "bootstrapRemoteVault">;

export async function openVaultLimitModal(
  app: App,
  options: { message: string; billingUrl?: string | null },
): Promise<void> {
  const modal = new VaultLimitModal(app, options);
  await modal.openAndWait();
}

export async function openCreateRemoteVaultModal(
  app: App,
  initialVaultName: string,
  organizations: { id: string; name: string }[] = [],
  actions?: CreationActions,
): Promise<CreateRemoteVaultInput | null> {
  const modal = new CreateRemoteVaultModal(app, initialVaultName, organizations, actions);
  return await modal.openAndWait();
}

class CreateRemoteVaultModal extends ConfirmationModal {
  private resolver: ((value: CreateRemoteVaultInput | null) => void) | null = null;
  private result: CreateRemoteVaultInput | null = null;
  private vaultName: string;
  private organizationId: string | undefined;
  private password = "";
  private confirmPassword = "";
  private backupConfirmed = false;
  private submitting = false;

  constructor(
    app: App,
    initialVaultName: string,
    private readonly organizations: { id: string; name: string }[],
    private readonly actions?: CreationActions,
  ) {
    super(app);
    this.vaultName = initialVaultName;
    this.organizationId = organizations[0]?.id;
    this.buildForm();
  }

  async openAndWait(): Promise<CreateRemoteVaultInput | null> {
    return await new Promise<CreateRemoteVaultInput | null>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  close(): void {
    if (!this.submitting) {
      super.close();
    }
  }

  private buildForm(): void {
    const { contentEl } = this;
    contentEl.addClass("synch-create-vault");
    const controls: BaseComponent[] = [];
    let creationUnconfirmed = false;
    let createdVaultId: string | undefined;
    let createButton: ButtonComponent | null = null;
    const updateCreateButtonState = (): void => {
      const validationError = this.getValidationError();
      createButton?.setDisabled(this.submitting || creationUnconfirmed || validationError !== null || !this.backupConfirmed);
    };
    let formError: FormErrorRegion | null = null;
    const updatePasswordError = (): void => {
      formError?.setError(this.getPasswordValidationError());
    };
    const submitCreate = async (): Promise<void> => {
      if (this.submitting || creationUnconfirmed) {
        return;
      }

      if (this.getValidationError() !== null || !this.backupConfirmed) {
        updatePasswordError();
        updateCreateButtonState();
        return;
      }

      const input: CreateRemoteVaultInput = {
        name: this.vaultName,
        ...(this.organizationId ? { organizationId: this.organizationId } : {}),
        password: this.password,
        confirmPassword: this.confirmPassword,
      };

      this.submitting = true;
      for (const control of controls) control.setDisabled(true);
      formError?.setError(null);
      updateCreateButtonState();
      try {
        if (createdVaultId !== undefined) {
          await this.actions?.bootstrapRemoteVault({ vaultId: createdVaultId, password: input.password });
        } else {
          await this.actions?.createRemoteVault(input, (id) => { createdVaultId = id; });
        }
        this.result = input;
        this.submitting = false;
        this.close();
      } catch (error) {
        this.submitting = false;
        if (error instanceof VaultCreationUnconfirmedError) {
          creationUnconfirmed = true;
          formError?.setError(t("vault.creationUnconfirmed"), []);
        } else {
          const connecting = createdVaultId !== undefined;
          if (connecting) {
            createButton?.setButtonText(t("plugin.retryServer"));
          } else {
            for (const control of controls) control.setDisabled(false);
          }
          const context = connecting ? "error.vaultConnection" : "error.vaultCreation";
          formError?.setError(formatSynchErrorNotice(error, context), []);
        }
        updateCreateButtonState();
      }
    };

    this.setTitle(t("vault.createHeader"));

    if (this.organizations.length > 0) {
      const organizationSetting = new Setting(contentEl).setName(t("sharing.organization"));
      organizationSetting.addDropdown((dropdown) => {
        controls.push(dropdown);
        for (const org of this.organizations) dropdown.addOption(org.id, org.name);
        dropdown.setValue(this.organizationId ?? "").onChange((value) => {
          this.organizationId = value;
        });
        labelSettingControl(organizationSetting, dropdown.selectEl);
      });
    }

    const vaultNameSetting = new Setting(contentEl)
      .setName(t("vault.name"))
      .setDesc(t("vault.nameDesc"));
    vaultNameSetting.addText((text) => {
      controls.push(text);
      labelSettingControl(vaultNameSetting, text.inputEl);
      text
        .setPlaceholder(t("vault.namePlaceholder"))
        .setValue(this.vaultName)
        .onChange((value) => {
          this.vaultName = value.trim();
          updateCreateButtonState();
        });
      submitOnEnter(text.inputEl, submitCreate);
    });

    const passwordControls: HTMLInputElement[] = [];
    let checklist: ReturnType<typeof createPasswordRulesChecklist> | null = null;
    let passwordInputEl!: HTMLInputElement;
    const passwordSetting = new Setting(contentEl)
      .setName(t("vault.password"))
      .setDesc(t("vault.passwordDescCreate"));
    passwordSetting.addText((text) => {
      controls.push(text);
      passwordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      labelSettingControl(passwordSetting, text.inputEl);
      text.setPlaceholder(t("vault.passwordPlaceholder")).onChange((value) => {
        this.password = value;
        checklist?.update(value);
        updatePasswordError();
        updateCreateButtonState();
      });
      submitOnEnter(text.inputEl, submitCreate);
    });
    controls.push(addPasswordRevealToggle(passwordSetting, passwordInputEl));

    checklist = createPasswordRulesChecklist(contentEl);

    let confirmPasswordInputEl!: HTMLInputElement;
    const confirmPasswordSetting = new Setting(contentEl)
      .setName(t("vault.confirmPassword"))
      .setDesc(t("vault.confirmPasswordDesc"));
    confirmPasswordSetting.addText((text) => {
      controls.push(text);
      confirmPasswordInputEl = text.inputEl;
      passwordControls.push(text.inputEl);
      text.inputEl.type = "password";
      text.inputEl.autocomplete = "new-password";
      labelSettingControl(confirmPasswordSetting, text.inputEl);
      text
        .setPlaceholder(t("vault.passwordConfirmPlaceholder"))
        .onChange((value) => {
          this.confirmPassword = value;
          updatePasswordError();
          updateCreateButtonState();
        });
      submitOnEnter(text.inputEl, submitCreate);
    });
    controls.push(addPasswordRevealToggle(confirmPasswordSetting, confirmPasswordInputEl));

    createPasswordRecoveryWarning(contentEl);

    const backupSetting = new Setting(contentEl)
      .setName(t("vault.backupAcknowledge"))
      .setDesc(t("vault.backupRisk"));
    backupSetting.addToggle((toggle) => {
      controls.push(toggle);
      labelSettingControl(backupSetting, toggle.toggleEl);
      toggle.setValue(this.backupConfirmed).onChange((value) => {
        this.backupConfirmed = value;
        updateCreateButtonState();
      });
    });

    formError = createFormErrorRegion(contentEl, {
      cls: "synch-modal-error",
      controls: passwordControls,
    });
    updatePasswordError();

    this.addCancelButton(t("cancel"));
    this.addButton((button) => {
      button.setButtonText(t("vault.create")).setCta().onClick(async () => {
        await submitCreate();
        // The form owns closing so failed submissions keep entered inputs intact.
        return true;
      });
      createButton = button;
      updateCreateButtonState();
    });
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.(this.result);
    this.resolver = null;
  }

  private getValidationError(): string | null {
    if (!this.vaultName.trim()) {
      return t("vault.nameRequired");
    }

    const passwordValidation = validateVaultPassword(this.password);
    if (!passwordValidation.ok) {
      return formatVaultPasswordValidationError(passwordValidation);
    }

    if (this.password !== this.confirmPassword) {
      return t("vault.passwordMismatch");
    }

    return null;
  }

  private getPasswordValidationError(): string | null {
    if (this.password === "" && this.confirmPassword === "") {
      return null;
    }

    const passwordValidation = validateVaultPassword(this.password);
    if (!passwordValidation.ok) {
      return formatVaultPasswordValidationError(passwordValidation);
    }

    if (this.confirmPassword !== "" && this.password !== this.confirmPassword) {
      return t("vault.passwordMismatch");
    }

    return null;
  }
}

class VaultLimitModal extends ConfirmationModal {
  private resolver: (() => void) | null = null;

  constructor(
    app: App,
    private readonly options: { message: string; billingUrl?: string | null },
  ) {
    super(app);
  }

  async openAndWait(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.resolver = resolve;
      this.open();
    });
  }

  onOpen(): void {
    const { contentEl } = this;
    this.setTitle(t("vault.limitReachedHeader"));
    contentEl.createEl("p", {
      cls: "synch-modal-hint",
      text: this.options.message,
    });

    this.addCancelButton(t("close"));

    const billingUrl = this.options.billingUrl;
    if (billingUrl) {
      this.addButton((button) => {
        button
          .setButtonText(t("subscription.upgrade"))
          .setCta()
          .onClick(() => {
            openExternalUrl(billingUrl);
          });
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolver?.();
    this.resolver = null;
  }
}
