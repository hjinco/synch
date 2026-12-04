import { decryptSyncMetadata } from "../../crypto/crypto";
import type { RemoteEntryState } from "../../remote/changes";
import type { PullEntryStateApplierDeps } from "../contracts";
import {
  DEFAULT_PREPARE_CONCURRENCY,
  mapWithConcurrency,
  metadataContextFromRemoteState,
  type PullEntryStateManifestItem,
} from "../types";

export async function createManifestItems(
  deps: Pick<PullEntryStateApplierDeps, "getRemoteVaultKey" | "prepareConcurrency">,
  states: RemoteEntryState[],
): Promise<PullEntryStateManifestItem[]> {
  const remoteVaultKey = deps.getRemoteVaultKey();

  // Settle every metadata worker before returning a failed prefetched page.
  const results = await mapWithConcurrency(
    states,
    deps.prepareConcurrency ?? DEFAULT_PREPARE_CONCURRENCY,
    async (state) => {
      try {
        return {
          ok: true as const,
          item: {
            state,
            metadata: await decryptSyncMetadata(
              remoteVaultKey,
              state.encryptedMetadata,
              metadataContextFromRemoteState(state),
            ),
          },
        };
      } catch (error) {
        return { ok: false as const, error };
      }
    },
  );
  return results.map((result) => {
    if (!result.ok) throw result.error;
    return result.item;
  });
}
