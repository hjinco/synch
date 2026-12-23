import { checkStorageQuota } from "../../domain/blobs/quota";
import {
  GC_MAX_PRESSURE_PASSES,
  GC_PRESSURE_WAIT_MS,
  type GcPassResult,
} from "../../domain/blobs/gc-policy";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { EngineRuntime } from "../ports/runtime";
import type { VaultActivity } from "../vault/activity";

type Dependencies = {
  activity: VaultActivity;
  runtime: Pick<EngineRuntime, "now" | "reportError" | "scheduleTimer">;
  state: Pick<CoordinatorStateStore, "readVaultLimits" | "readStorageUsedBytes">;
  hasWork: (now: number) => boolean;
  collect: (deadline: number) => Promise<GcPassResult>;
};

type MetadataTarget = { maximumUsedBytes: number; usedBytes(): number };

type Round = {
  metadata?: MetadataTarget;
  requiredBytes: number;
  deadline: number;
  resumed: Promise<void>;
};

/** One pause per vault. Draining and all collection passes share the same budget. */
export function createQuotaReclaimer({ activity, runtime, state, hasWork, collect }: Dependencies) {
  let current: Round | undefined;

  async function reclaim(round: Round) {
    for (let pass = 0; pass < GC_MAX_PRESSURE_PASSES; pass++) {
      const now = runtime.now();
      if (activity.isClosed || now >= round.deadline) return;
      const { storageLimitBytes: limit } = state.readVaultLimits();
      const payloadBlocked =
        limit > 0 &&
        round.requiredBytes <= limit &&
        checkStorageQuota(
          {
            storageUsedBytes: state.readStorageUsedBytes(),
            storageLimitBytes: limit,
          },
          round.requiredBytes,
        );
      // A failed post-write check rolled back its own page growth. Try one
      // bounded pass before comparing the new size to the target.
      const metadataBlocked =
        round.metadata &&
        (pass === 0 || round.metadata.usedBytes() > round.metadata.maximumUsedBytes);
      if (!payloadBlocked && !metadataBlocked) return;
      if (!hasWork(now)) return;
      if ((await collect(round.deadline)) === "disabled") return;
    }
  }

  return function reclaimForReservation(
    sizeBytes: number,
    metadata?: MetadataTarget,
  ): Promise<void> | undefined {
    if (activity.isClosed) return;
    // An impossible allocation must not replace a smaller caller's
    // reclaim target when metadata and payload failures share a pause.
    if (metadata) {
      const { storageLimitBytes } = state.readVaultLimits();
      if (storageLimitBytes > 0 && sizeBytes > storageLimitBytes) return;
    }
    if (current) {
      current.requiredBytes = Math.max(current.requiredBytes, sizeBytes);
      if (
        metadata &&
        (!current.metadata || metadata.maximumUsedBytes < current.metadata.maximumUsedBytes)
      ) {
        current.metadata = metadata;
      }
      return current.resumed;
    }
    const now = runtime.now();
    if (!hasWork(now)) return;

    const { drained, resumed } = activity.pause();
    const round = {
      metadata,
      requiredBytes: sizeBytes,
      deadline: now + GC_PRESSURE_WAIT_MS,
      resumed,
    };
    current = round;
    // Release waiters on timeout. Keep the round until outstanding work settles
    // so another reservation cannot pause the vault behind the same slow DELETE.
    const cancel = runtime.scheduleTimer(() => activity.resume(), GC_PRESSURE_WAIT_MS);
    void drained
      .then(() => reclaim(round))
      .catch((error) => runtime.reportError("[sync-coordinator] quota cleanup failed", { error }))
      .finally(() => {
        cancel();
        current = undefined;
        activity.resume();
      });
    return resumed;
  };
}
