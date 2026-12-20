import { DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Banner, BannerDescription } from "@/components/ui/banner";
import { Field, FieldLabel, FieldError } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { useEffect, useState, type SubmitEvent } from "react";
import { BusyButton, Modal } from "./common";
import {
  PasswordInput,
  PasswordRulesChecklist,
  SoloPasswordWarning,
} from "./password-fields";
import { ApiError, request } from "../lib/api";
import { cn } from "@/lib/utils";
import { typeClass } from "@/lib/size-context";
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
  t: Translator<"vaults">;
  onClose: () => void;
  onSuccess: (name: string) => void;
}

export function CreateVaultDialog({
  t,
  organizationId,
  onClose,
  onSuccess,
}: DialogProps & { organizationId: string }) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const loadedCrypto = useVaultCrypto();
  const passwordRules =
    loadedCrypto && typeof loadedCrypto.evaluateVaultPasswordRules === "function"
      ? loadedCrypto.evaluateVaultPasswordRules(password)
      : null;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("nameRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      let vaultCrypto: VaultCryptoModule;
      try {
        vaultCrypto = loadedCrypto ?? (await loadVaultCrypto());
      } catch {
        setError(t("cryptoLoadFailed"));
        return;
      }
      const validation = vaultCrypto.validateVaultPassword(password);
      if (!validation.ok) {
        setError(
          t(passwordErrors[validation.code], { count: validation.count ?? "" }),
        );
        return;
      }
      if (password !== confirmation) {
        setError(t("passwordMismatch"));
        return;
      }
      // Production-strength Argon2id and key wrapping run only in the browser.
      const { envelope, remoteVaultKey } =
        await vaultCrypto.createPasswordWrappedRemoteVaultKey(password);
      try {
        await request("/v1/vaults", {
          method: "POST",
          fallback: t("unableToCreateVault"),
          body: {
            name: trimmedName,
            organizationId,
            initialWrapper: { kind: "password", envelope },
          },
        });
      } finally {
        remoteVaultKey.fill(0);
      }
      setPassword("");
      setConfirmation("");
      onSuccess(trimmedName);
    } catch (error) {
      setError(error instanceof ApiError ? error.message : t("apiUnavailable"));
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
            <Field>
              <FieldLabel htmlFor="create-name">
                {t("createNameLabel")}
              </FieldLabel>
              <Input
                id="create-name"
                autoComplete="off"
                autoFocus
                value={name}
                disabled={busy}
                onChange={(event) => {
                  setName(event.target.value);
                  setError("");
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="create-password">
                {t("createPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="create-password"
                t={t}
                aria-describedby="create-password-rules create-password-hint"
                autoComplete="new-password"
                value={password}
                disabled={busy}
                onChange={(event) => {
                  setPassword(event.target.value);
                  setError("");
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
            </Field>
            <Field>
              <FieldLabel htmlFor="create-password-confirm">
                {t("createConfirmPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="create-password-confirm"
                t={t}
                autoComplete="new-password"
                value={confirmation}
                disabled={busy}
                onChange={(event) => {
                  setConfirmation(event.target.value);
                  setError("");
                }}
              />
            </Field>
            <SoloPasswordWarning t={t} />
            {error && <FieldError id="create-error">{error}</FieldError>}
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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const loadedCrypto = useVaultCrypto();
  const passwordRules =
    loadedCrypto && typeof loadedCrypto.evaluateVaultPasswordRules === "function"
      ? loadedCrypto.evaluateVaultPasswordRules(newPassword)
      : null;

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (!currentPassword) {
      setError(t("currentPasswordRequired"));
      return;
    }
    setBusy(true);
    setError("");
    try {
      let vaultCrypto: VaultCryptoModule;
      try {
        vaultCrypto = loadedCrypto ?? (await loadVaultCrypto());
      } catch {
        setError(t("cryptoLoadFailed"));
        return;
      }
      const validation = vaultCrypto.validateVaultPassword(newPassword);
      if (!validation.ok) {
        setError(
          t(passwordErrors[validation.code], { count: validation.count ?? "" }),
        );
        return;
      }
      if (newPassword !== confirmation) {
        setError(t("passwordMismatch"));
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
        setError(t("noPasswordWrapper"));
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
          setError(t("currentPasswordIncorrect"));
          return;
        }
        throw unwrapError;
      }

      try {
        const envelope = await vaultCrypto.wrapRemoteVaultKeyWithPassword(
          newPassword,
          remoteVaultKey,
          { binding: { vaultId: vault.id, userId } },
        );
        await request(
          `/v1/vaults/${encodeURIComponent(vault.id)}/password-wrapper`,
          {
            method: "PUT",
            fallback: t("unableToChangePassword"),
            body: { envelope },
          },
        );
      } finally {
        remoteVaultKey.fill(0);
      }

      setCurrentPassword("");
      setNewPassword("");
      setConfirmation("");
      onSuccess(vault.name);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("apiUnavailable"));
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
            <Field>
              <FieldLabel htmlFor="current-password">
                {t("currentPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="current-password"
                t={t}
                autoComplete="current-password"
                autoFocus
                value={currentPassword}
                disabled={busy}
                onChange={(event) => {
                  setCurrentPassword(event.target.value);
                  setError("");
                }}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="new-password">
                {t("newPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="new-password"
                t={t}
                aria-describedby="change-password-rules"
                autoComplete="new-password"
                value={newPassword}
                disabled={busy}
                onChange={(event) => {
                  setNewPassword(event.target.value);
                  setError("");
                }}
              />
              <PasswordRulesChecklist
                id="change-password-rules"
                t={t}
                rules={passwordRules}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="confirm-new-password">
                {t("confirmNewPasswordLabel")}
              </FieldLabel>
              <PasswordInput
                id="confirm-new-password"
                t={t}
                autoComplete="new-password"
                value={confirmation}
                disabled={busy}
                onChange={(event) => {
                  setConfirmation(event.target.value);
                  setError("");
                }}
              />
            </Field>
            <SoloPasswordWarning t={t} />
            {error && <FieldError id="change-password-error">{error}</FieldError>}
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
      setError(error instanceof ApiError ? error.message : t("apiUnavailable"));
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
          <Field>
            <FieldLabel htmlFor="confirm-name">{t("confirmLabel")}</FieldLabel>
            <Input
              id="confirm-name"
              autoComplete="off"
              autoFocus
              disabled={busy}
              value={confirmation}
              onChange={(event) => setConfirmation(event.target.value)}
            />
          </Field>
          {error && <FieldError>{error}</FieldError>}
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
