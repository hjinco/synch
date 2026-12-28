import { DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Banner, BannerDescription } from "@/components/ui/banner";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { Input, type InputProps } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useEffect, useState, type SubmitEvent } from "react";
import { BusyButton, Modal } from "./common";
import {
  PasswordRecoveryWarning,
  PasswordRulesChecklist,
} from "./password-fields";
import { ApiError, errorMessage, request } from "../lib/api";
import { icons } from "@/lib/icons";
import { nestedRadius, useShape } from "@/lib/shape-context";
import { cn } from "@/lib/utils";
import { typeClass, useSize } from "@/lib/size-context";
import type { Translator } from "../lib/i18n";
import type { Vault, DeletionStatus } from "../pages/vaults";
import type { RemoteVaultKeyEnvelope } from "../../vendor/types";

export const loadVaultCrypto = () => import("../../vendor/vault-crypto.js");
type VaultCryptoModule = Awaited<ReturnType<typeof loadVaultCrypto>>;
const passwordErrors = {
  required: "passwordRequired",
  outer_spaces: "passwordOuterSpaces",
  min_length: "passwordMinLength",
  max_length: "passwordMaxLength",
  too_weak: "passwordTooWeak",
  repeated_character: "passwordRepeatedCharacter",
  simple_sequence: "passwordSimpleSequence",
} as const;

function useVaultCrypto(): VaultCryptoModule | null {
  const [vaultCrypto, setVaultCrypto] = useState<VaultCryptoModule | null>(null);

  useEffect(() => {
    let active = true;
    void loadVaultCrypto()
      .then((mod) => {
        if (active) setVaultCrypto(mod);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  return vaultCrypto;
}

interface DialogProps {
  locale?: string;
  t: Translator<"vaults">;
  onClose: () => void;
  onSuccess: (name: string) => void;
}

type CreateVaultErrorTarget = "name" | "password" | "confirmation" | "form";
type CreateVaultError = { target: CreateVaultErrorTarget; message: string } | null;

function PasswordInput({
  revealed,
  onToggle,
  showLabel,
  hideLabel,
  disabled,
  className,
  ...props
}: Omit<InputProps, "type"> & {
  revealed: boolean;
  onToggle: () => void;
  showLabel: string;
  hideLabel: string;
}) {
  const shape = useShape();
  const sizeClasses = useSize(props.size);
  const compact = sizeClasses.variant === "compact";
  const inset = compact ? 2 : 4;
  const buttonRadius = nestedRadius(shape.bgRadius, inset);
  const Icon = revealed ? icons["eye-off"] : icons.eye;

  return (
    <span data-slot="input-password" className="relative block w-full min-w-0">
      <Input
        {...props}
        type={revealed ? "text" : "password"}
        disabled={disabled}
        className={cn(compact ? "pr-[30px]" : "pr-[40px]", className)}
      />
      <span
        className="absolute inset-y-0 flex items-center"
        style={{ right: inset }}
      >
        <button
          type="button"
          aria-label={revealed ? hideLabel : showLabel}
          aria-pressed={revealed}
          disabled={disabled}
          onClick={onToggle}
          className={cn(
            "flex shrink-0 cursor-pointer items-center justify-center text-muted-foreground outline-none",
            "transition-colors duration-80 hover:bg-hover hover:text-foreground",
            "focus-visible:ring-1 focus-visible:ring-foreground/40",
            "disabled:pointer-events-none disabled:opacity-50",
            compact ? "size-6" : "size-7",
          )}
          style={{ borderRadius: buttonRadius }}
        >
          <Icon size={sizeClasses.icon} strokeWidth={1.5} aria-hidden />
        </button>
      </span>
    </span>
  );
}

export function CreateVaultDialog({
  locale,
  t,
  organizationId,
  onClose,
  onSuccess,
}: DialogProps & { organizationId: string }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmation, setShowConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CreateVaultError>(null);
  const loadedCrypto = useVaultCrypto();
  const passwordRules =
    loadedCrypto && typeof loadedCrypto.evaluateVaultPasswordRules === "function"
      ? loadedCrypto.evaluateVaultPasswordRules(password)
      : null;

  const nameInvalid = error?.target === "name";
  const passwordInvalid = error?.target === "password";
  const confirmationInvalid = error?.target === "confirmation";

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError({ target: "name", message: t("nameRequired") });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let vaultCrypto: VaultCryptoModule;
      try {
        vaultCrypto = loadedCrypto ?? (await loadVaultCrypto());
      } catch {
        setError({ target: "form", message: t("cryptoLoadFailed") });
        return;
      }
      const validation = vaultCrypto.validateVaultPassword(password);
      if (!validation.ok) {
        setError({
          target: "password",
          message: t(passwordErrors[validation.code], { count: validation.count ?? "" }),
        });
        return;
      }
      if (password !== confirmation) {
        setError({ target: "confirmation", message: t("passwordMismatch") });
        return;
      }
      // Production-strength Argon2id and key wrapping run only in the browser.
      const { envelope, remoteVaultKey } =
        await vaultCrypto.createPasswordWrappedRemoteVaultKey(password);
      remoteVaultKey.fill(0);
      await request("/v1/vaults", {
        method: "POST",
        fallback: t("unableToCreateVault"),
        body: {
          name: trimmedName,
          organizationId,
          initialWrapper: { kind: "password", envelope },
        },
      });
      setPassword("");
      setConfirmation("");
      onSuccess(trimmedName);
    } catch (error) {
      setError({
        target: "form",
        message: error instanceof ApiError ? errorMessage(error, t("apiUnavailable"), locale) : t("apiUnavailable"),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      id="create-dialog"
      title={t("createTitle")}
      busy={busy}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <div className="mb-4 grid min-w-0 gap-3">
          <div className="grid gap-1.5 pr-7">
            <DialogTitle>{t("createTitle")}</DialogTitle>
            <p className={cn(typeClass("body", "compact"), "text-muted-foreground")}>
              {t("createIntro")}
            </p>
          </div>
          <div className="flex flex-col gap-3">
            <Field data-invalid={nameInvalid || undefined}>
              <FieldLabel htmlFor="create-name">
                {t("createNameLabel")}
              </FieldLabel>
              <Input
                id="create-name"
                aria-invalid={nameInvalid || undefined}
                autoComplete="off"
                autoFocus
                value={name}
                disabled={busy}
                onChange={(event) => {
                  setName(event.target.value);
                  setError(null);
                }}
              />
              {nameInvalid && <FieldError id="create-error">{error.message}</FieldError>}
            </Field>
            <Field data-invalid={passwordInvalid || undefined}>
              <FieldLabel htmlFor="create-password">
                {t("createPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="create-password"
                aria-describedby="create-password-rules create-password-hint"
                aria-invalid={passwordInvalid || undefined}
                autoComplete="new-password"
                value={password}
                disabled={busy}
                revealed={showPassword}
                showLabel={t("showPassword")}
                hideLabel={t("hidePassword")}
                onToggle={() => setShowPassword((value) => !value)}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setError(null);
                }}
              />
              <PasswordRulesChecklist
                id="create-password-rules"
                t={t}
                rules={passwordRules}
              />
              <p id="create-password-hint" className={cn(typeClass("caption", "compact"), "text-muted-foreground")}>
                {t("createPasswordHint")}
              </p>
              {passwordInvalid && <FieldError id="create-error">{error.message}</FieldError>}
            </Field>
            <Field data-invalid={confirmationInvalid || undefined}>
              <FieldLabel htmlFor="create-password-confirm">
                {t("createConfirmPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="create-password-confirm"
                aria-invalid={confirmationInvalid || undefined}
                autoComplete="new-password"
                value={confirmation}
                disabled={busy}
                revealed={showConfirmation}
                showLabel={t("showPassword")}
                hideLabel={t("hidePassword")}
                onToggle={() => setShowConfirmation((value) => !value)}
                onChange={(event) => {
                  setConfirmation(event.target.value);
                  setError(null);
                }}
              />
              {confirmationInvalid && <FieldError id="create-error">{error.message}</FieldError>}
            </Field>
            <PasswordRecoveryWarning t={t} />
            {error?.target === "form" && <FieldError id="create-error">{error.message}</FieldError>}
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="tertiary"
            disabled={busy}
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <BusyButton
            busy={busy}
            id="confirm-create"
            type="submit"
            variant="primary"
            disabled={busy || !name.trim() || !password || !confirmation}
          >
            {t(busy ? "creating" : "createConfirm")}
          </BusyButton>
        </DialogFooter>
      </form>
    </Modal>
  );
}

interface BootstrapResponse {
  vault: {
    id: string;
    activeKeyVersion: number;
  };
  wrappers: Array<{
    id: string;
    keyVersion: number;
    kind: string;
    userId: string | null;
    envelope: RemoteVaultKeyEnvelope;
    revokedAt: string | null;
  }>;
}

type ChangePasswordErrorTarget = "current" | "new" | "confirmation" | "form";
type ChangePasswordError = { target: ChangePasswordErrorTarget; message: string } | null;

function isWrongPasswordError(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "OperationError") {
    return true;
  }
  if (error instanceof Error && error.name === "VaultPasswordError") {
    return true;
  }
  return false;
}

export function ChangeVaultPasswordDialog({
  locale,
  t,
  vault,
  userId,
  onClose,
  onSuccess,
}: DialogProps & {
  vault: Vault;
  userId: string;
}) {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirmation, setShowConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ChangePasswordError>(null);
  const loadedCrypto = useVaultCrypto();
  const passwordRules =
    loadedCrypto && typeof loadedCrypto.evaluateVaultPasswordRules === "function"
      ? loadedCrypto.evaluateVaultPasswordRules(newPassword)
      : null;

  const currentInvalid = error?.target === "current";
  const newInvalid = error?.target === "new";
  const confirmationInvalid = error?.target === "confirmation";

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setError({ target: "current", message: t("currentPasswordRequired") });
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let vaultCrypto: VaultCryptoModule;
      try {
        vaultCrypto = loadedCrypto ?? (await loadVaultCrypto());
      } catch {
        setError({ target: "form", message: t("cryptoLoadFailed") });
        return;
      }
      const validation = vaultCrypto.validateVaultPassword(newPassword);
      if (!validation.ok) {
        setError({
          target: "new",
          message: t(passwordErrors[validation.code], { count: validation.count ?? "" }),
        });
        return;
      }
      if (newPassword !== confirmation) {
        setError({ target: "confirmation", message: t("passwordMismatch") });
        return;
      }

      const bootstrap = await request<BootstrapResponse>(
        `/v1/vaults/${encodeURIComponent(vault.id)}/bootstrap`,
        {
          fallback: t("unableToLoadBootstrap"),
        },
      );

      const activeKeyVersion = bootstrap.vault.activeKeyVersion;
      const activeWrappers = bootstrap.wrappers.filter(
        (candidate) =>
          candidate.kind === "password" &&
          candidate.keyVersion === activeKeyVersion &&
          candidate.revokedAt === null,
      );
      const wrapper =
        activeWrappers.find((candidate) => candidate.userId === userId) ??
        activeWrappers.find((candidate) => candidate.userId !== null) ??
        activeWrappers[0];
      if (!wrapper) {
        setError({ target: "form", message: t("noPasswordWrapper") });
        return;
      }

      let remoteVaultKey: Uint8Array;
      try {
        remoteVaultKey = await vaultCrypto.unwrapRemoteVaultKeyWithPassword(
          currentPassword,
          wrapper.envelope,
          { vaultId: vault.id, userId },
        );
      } catch (unwrapError) {
        if (isWrongPasswordError(unwrapError)) {
          setError({ target: "current", message: t("currentPasswordIncorrect") });
          return;
        }
        throw unwrapError;
      }

      let envelope: RemoteVaultKeyEnvelope;
      try {
        envelope = await vaultCrypto.wrapRemoteVaultKeyWithPassword(
          newPassword,
          remoteVaultKey,
          { binding: { vaultId: vault.id, userId } },
        );
      } finally {
        remoteVaultKey.fill(0);
      }

      await request(
        `/v1/vaults/${encodeURIComponent(vault.id)}/password-wrapper`,
        {
          method: "PUT",
          fallback: t("unableToChangePassword"),
          body: { envelope },
        },
      );

      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      onSuccess(vault.name);
    } catch (err) {
      setError({
        target: "form",
        message: err instanceof ApiError ? errorMessage(err, t("apiUnavailable"), locale) : t("apiUnavailable"),
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      id="change-password-dialog"
      title={t("changePasswordTitle")}
      busy={busy}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <div className="mb-4 grid min-w-0 gap-3">
          <div className="grid gap-1.5 pr-7">
            <DialogTitle>{t("changePasswordTitle")}</DialogTitle>
            <p className={cn(typeClass("body", "compact"), "text-muted-foreground")}>
              {t("changePasswordIntro", { name: vault.name })}
            </p>
          </div>
          <div className="flex flex-col gap-3">
            <Field data-invalid={currentInvalid || undefined}>
              <FieldLabel htmlFor="current-password">
                {t("currentPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="current-password"
                aria-invalid={currentInvalid || undefined}
                autoComplete="current-password"
                autoFocus
                value={currentPassword}
                disabled={busy}
                revealed={showCurrent}
                showLabel={t("showPassword")}
                hideLabel={t("hidePassword")}
                onToggle={() => setShowCurrent((value) => !value)}
                onChange={(event) => {
                  setCurrentPassword(event.target.value);
                  setError(null);
                }}
              />
              {currentInvalid && <FieldError id="change-password-error">{error.message}</FieldError>}
            </Field>
            <Field data-invalid={newInvalid || undefined}>
              <FieldLabel htmlFor="new-password">
                {t("newPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="new-password"
                aria-describedby="change-password-rules"
                aria-invalid={newInvalid || undefined}
                autoComplete="new-password"
                value={newPassword}
                disabled={busy}
                revealed={showNew}
                showLabel={t("showPassword")}
                hideLabel={t("hidePassword")}
                onToggle={() => setShowNew((value) => !value)}
                onChange={(event) => {
                  setNewPassword(event.target.value);
                  setError(null);
                }}
              />
              <PasswordRulesChecklist
                id="change-password-rules"
                t={t}
                rules={passwordRules}
              />
              {newInvalid && <FieldError id="change-password-error">{error.message}</FieldError>}
            </Field>
            <Field data-invalid={confirmationInvalid || undefined}>
              <FieldLabel htmlFor="confirm-new-password">
                {t("confirmNewPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="confirm-new-password"
                aria-invalid={confirmationInvalid || undefined}
                autoComplete="new-password"
                value={confirmation}
                disabled={busy}
                revealed={showConfirmation}
                showLabel={t("showPassword")}
                hideLabel={t("hidePassword")}
                onToggle={() => setShowConfirmation((value) => !value)}
                onChange={(event) => {
                  setConfirmation(event.target.value);
                  setError(null);
                }}
              />
              {confirmationInvalid && <FieldError id="change-password-error">{error.message}</FieldError>}
            </Field>
            <PasswordRecoveryWarning t={t} />
            {error?.target === "form" && <FieldError id="change-password-error">{error.message}</FieldError>}
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="tertiary"
            disabled={busy}
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <BusyButton
            busy={busy}
            id="confirm-change-password"
            type="submit"
            variant="primary"
            disabled={busy || !currentPassword || !newPassword || !confirmation}
          >
            {t(busy ? "updatingPassword" : "updatePassword")}
          </BusyButton>
        </DialogFooter>
      </form>
    </Modal>
  );
}

export function DeleteVaultDialog({
  locale,
  t,
  vault,
  onClose,
  onSuccess,
}: Omit<DialogProps, "onSuccess"> & {
  vault: Vault;
  onSuccess: (name: string, status: DeletionStatus) => void;
}) {
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || confirmation !== vault.name) return;
    setBusy(true);
    setError("");
    try {
      const result = await request<{ vault: { deletionStatus: DeletionStatus } }>(`/v1/vaults/${encodeURIComponent(vault.id)}`, {
        method: "DELETE",
        fallback: t("unableToDeleteVault"),
      });
      onSuccess(vault.name, result.vault.deletionStatus);
    } catch (error) {
      setError(error instanceof ApiError ? errorMessage(error, t("apiUnavailable"), locale) : t("apiUnavailable"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      id="delete-dialog"
      title={t("deleteTitle")}
      busy={busy}
      onClose={onClose}
    >
      <form
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <div className="mb-4 grid min-w-0 gap-3">
          <div className="pr-7">
            <DialogTitle>{t("deleteTitle")}</DialogTitle>
          </div>
          <Banner status="error" contrast="low" size="compact">
            <BannerDescription>
              {t("deleteCopy", { name: vault.name })}
            </BannerDescription>
          </Banner>
          <Field data-invalid={Boolean(error) || undefined}>
            <FieldLabel htmlFor="confirm-name">{t("confirmLabel")}</FieldLabel>
            <Input
              id="confirm-name"
              aria-invalid={Boolean(error) || undefined}
              autoComplete="off"
              autoFocus
              disabled={busy}
              value={confirmation}
              onChange={(event) => {
                setConfirmation(event.target.value);
                setError("");
              }}
            />
            {error && <FieldError>{error}</FieldError>}
          </Field>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="tertiary"
            disabled={busy}
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <BusyButton
            busy={busy}
            id="confirm-delete"
            type="submit"
            variant="destructive"
            disabled={busy || confirmation !== vault.name}
          >
            {t(busy ? "deleting" : "deletePermanently")}
          </BusyButton>
        </DialogFooter>
      </form>
    </Modal>
  );
}
