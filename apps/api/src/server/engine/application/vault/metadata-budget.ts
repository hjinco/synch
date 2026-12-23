import type { Declaration, UploadPlan } from "../../domain/transfers/upload";
import { SyncCoordinatorApplicationError } from "../errors";
import type { EngineRuntime } from "../ports/runtime";

export type DatabaseCapacity = {
  limitBytes: number;
  usedBytes(): number;
};

// Admission estimates include the edge's two indexes and a possible new
// object and its indexes. Recheck real usage in every write transaction.
const MEMBER_BYTES = 512;
const ALLOCATION_BYTES = 8192;

export function createMetadataBudget(
  capacity: DatabaseCapacity | undefined,
  log: EngineRuntime["logInfo"],
) {
  if (!capacity) return undefined;
  const meter = capacity;
  const { limitBytes } = meter;
  if (!Number.isSafeInteger(limitBytes) || limitBytes <= 0)
    throw new Error("Invalid vault database limit");
  const reserve = Math.min(64 * 1024 * 1024, Math.ceil(limitBytes / 10));
  const headroom = {
    allocation: reserve,
    publication: Math.ceil(reserve / 2),
    read: Math.ceil(reserve / 4),
  };
  let warned = false;

  function sample() {
    const usedBytes = meter.usedBytes();
    if (!Number.isSafeInteger(usedBytes) || usedBytes < 0) {
      throw new SyncCoordinatorApplicationError("metadata_capacity");
    }
    return usedBytes;
  }

  function check(
    vaultId: string,
    growth: number,
    phase: keyof typeof headroom = "allocation",
    usedBytes = sample(),
  ) {
    const protectedBytes = headroom[phase];
    const nearLimit = usedBytes + growth >= limitBytes - 2 * reserve;
    if (nearLimit && !warned) {
      log("[sync-coordinator] vault database approaching capacity", {
        vaultId,
        usedBytes,
        limitBytes,
        protectedBytes,
      });
    }
    warned = nearLimit;
    if (usedBytes + growth > limitBytes - protectedBytes) {
      const maximumUsedBytes = limitBytes - protectedBytes - growth;
      throw new SyncCoordinatorApplicationError("metadata_capacity", { maximumUsedBytes });
    }
  }

  return {
    usedBytes: sample,
    reserveRoot(vaultId: string, plan: UploadPlan) {
      check(vaultId, ALLOCATION_BYTES + MEMBER_BYTES * plan.expectedMembers);
    },
    declare(vaultId: string, input: Declaration, outstanding: number) {
      const edges = input.children.reduce(
        (count, child) => count + 1 + (child.pageMembers ?? 0),
        outstanding,
      );
      check(vaultId, ALLOCATION_BYTES + MEMBER_BYTES * edges);
    },
    // One measurement for the whole batch, taken lazily on the first
    // accepted change. A replay or rejection consumes no new metadata.
    publication(vaultId: string) {
      let start: number | undefined;
      let growth = 0;
      return (metadata: string, captured?: string) => {
        start ??= sample();
        // Three UTF-8 bytes per UTF-16 code unit is a safe upper bound.
        growth += ALLOCATION_BYTES + 3 * (metadata.length + (captured?.length ?? 0));
        check(vaultId, growth, "publication", start);
      };
    },
    reader(vaultId: string) {
      // Ordinary GETs reuse the same pages even when the budget is
      // exhausted. Only growing the active lease set needs headroom.
      const before = sample();
      return () => {
        const after = sample();
        if (after > before) check(vaultId, 0, "read", after);
      };
    },
    verify(vaultId: string, phase: "allocation" | "publication" = "allocation") {
      check(vaultId, 0, phase);
    },
  };
}

export type MetadataBudget = ReturnType<typeof createMetadataBudget>;
