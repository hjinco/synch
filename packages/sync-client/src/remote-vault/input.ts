import { validateVaultPassword, type VaultPasswordValidation } from "@synch/vault-crypto";

export interface CreateRemoteVaultInput {
  organizationId?: string;
  name: string;
  password: string;
  confirmPassword: string;
}

export interface BootstrapRemoteVaultInput {
  vaultId: string;
  password: string;
}

export type RemoteVaultInputFailure =
  | { kind: "name_required" }
  | { kind: "password_mismatch" }
  | {
      kind: "invalid_password";
      validation: Extract<VaultPasswordValidation, { ok: false }>;
    };

// Carries input validation failures as codes. The user-facing message is
// formatted by the host display layer.
export class RemoteVaultInputError extends Error {
  constructor(readonly failure: RemoteVaultInputFailure) {
    super(`Invalid remote vault input: ${failure.kind}`);
    this.name = "RemoteVaultInputError";
  }
}

export function validateCreateInput(input: CreateRemoteVaultInput): void {
  if (!input.name.trim()) {
    throw new RemoteVaultInputError({ kind: "name_required" });
  }

  const passwordValidation = validateVaultPassword(input.password);
  if (!passwordValidation.ok) {
    throw new RemoteVaultInputError({
      kind: "invalid_password",
      validation: passwordValidation,
    });
  }

  if (input.password !== input.confirmPassword) {
    throw new RemoteVaultInputError({ kind: "password_mismatch" });
  }
}
