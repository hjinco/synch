import { validateVaultPassword, type KeyTransferContext } from "@synch/vault-crypto";
import type { VaultKeyRequest } from "./client";

export function transferContext(request: VaultKeyRequest): KeyTransferContext {
  return {
    requestId: request.id,
    vaultId: request.vaultId,
    userId: request.userId,
    accessVersion: request.accessVersion,
  };
}

export function verifyRecipient(
  request: VaultKeyRequest,
  vaultId: string,
  userId: string,
  receiver: { id: string; publicKey: string },
) {
  if (
    request.id !== receiver.id ||
    request.userId !== userId ||
    request.vaultId !== vaultId ||
    request.publicKey !== receiver.publicKey
  )
    throw new Error("The key request does not match this device and account.");
}

export function validatePassword(password: string, confirmPassword: string) {
  if (password !== confirmPassword) throw new Error("Passwords do not match.");
  const result = validateVaultPassword(password);
  if (!result.ok) throw new Error(result.message);
}
