import { unwrapRemoteVaultKeyWithPassword } from "@synch/vault-crypto";
import type { RemoteVaultBootstrapResponse, RemoteVaultKeyWrapperRecord } from "./types";

export async function unwrapRemoteVaultKey(
  password: string,
  envelope: RemoteVaultBootstrapResponse["wrappers"][number]["envelope"],
  binding: { vaultId: string; userId: string },
): Promise<Uint8Array> {
  try {
    return await unwrapRemoteVaultKeyWithPassword(password, envelope, binding);
  } catch (error) {
    if (isCryptoOperationError(error)) {
      throw new Error("Unable to unlock vault. Check the password and try again.");
    }

    throw error;
  }
}

function isCryptoOperationError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "OperationError";
}

export function findPasswordWrapper(
  wrappers: RemoteVaultKeyWrapperRecord[],
): RemoteVaultKeyWrapperRecord {
  const wrapper =
    wrappers.find(
      (candidate) =>
        candidate.kind === "password" && candidate.userId !== null && candidate.revokedAt === null,
    ) ??
    wrappers.find((candidate) => candidate.kind === "password" && candidate.revokedAt === null);

  if (!wrapper) {
    throw new Error("No active password wrapper found for this vault.");
  }

  return wrapper;
}
