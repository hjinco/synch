import { decryptSyncMetadata } from "../../crypto/crypto";
import { metadataContextFromPendingMutation } from "../../crypto/mutation-metadata";
import type { PendingMutationRow } from "../../store/records";
import type { SyncVaultPathAliases } from "../../vault/ports";

/** Content edits retain the remote spelling of a path mapped onto a shared
 * local directory. An explicit pending rename already carries its own spelling. */
export async function pathForLocalEdit({
  path, localPath, remotePath, vault, getPending, getRemoteVaultKey,
}: {
  path: string;
  localPath: string | null | undefined;
  remotePath: string | null | undefined;
  vault: SyncVaultPathAliases;
  getPending: () => PendingMutationRow | null | Promise<PendingMutationRow | null>;
  getRemoteVaultKey: () => Uint8Array;
}): Promise<string> {
  if (path !== localPath || !remotePath || remotePath === path ||
      !await vault.areSameFilePaths?.(path, remotePath)) return path;
  const pending = await getPending();
  if (pending?.op !== "upsert") return remotePath;
  return (await decryptSyncMetadata(getRemoteVaultKey(), pending.encryptedMetadata,
    metadataContextFromPendingMutation(pending))).path;
}
