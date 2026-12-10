import { unwrapRemoteVaultKeyWithPassword } from "@synch/vault-crypto";
import type { RemoteVaultKeyWrapperRecord } from "./types";

export async function unwrapRemoteVaultKey(
  password: string,
  envelope: RemoteVaultKeyWrapperRecord["envelope"],
  binding: { vaultId: string; userId: string },
): Promise<Uint8Array> {
  try {
    return await unwrapRemoteVaultKeyWithPassword(password, envelope, binding);
  } catch (error) {
    if (error instanceof DOMException && error.name === "OperationError") {
      // eslint-disable-next-line preserve-caught-error -- Keep the Web Crypto error out of user-facing diagnostics.
      throw new Error("Unable to unlock vault. Check the password and try again.");
    }

    throw error;
  }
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
