import { SyncCoordinatorApplicationError } from "../errors";
import type { VaultConnections } from "../ports/session";
import type { CoordinatorStateStore } from "../ports/coordinator-state-store";
import type { SyncPauseState } from "../../domain/vault-health/state";

import { decideManualPause } from "../../domain/vault-health/pause-policy";
import type { EngineRuntime } from "../ports/runtime";

export function createPauseControls(
  runtime: Pick<EngineRuntime, "now" | "logInfo">,
  state: Pick<
    CoordinatorStateStore,
    "vaultStateExistsFor" | "readSyncPause" | "clearSyncPause" | "pauseSync"
  >,
  sockets: Pick<VaultConnections, "closeAllSockets">,
) {
  function readSyncPause(vaultId: string): SyncPauseState | null {
    if (!state.vaultStateExistsFor(vaultId)) {
      return null;
    }
    return state.readSyncPause();
  }

  function setSyncPause(
    vaultId: string,
    reason: string | null,
    source: "operator" | "client" = "operator",
  ): { syncPause: SyncPauseState | null } {
    if (!state.vaultStateExistsFor(vaultId)) {
      throw new SyncCoordinatorApplicationError("not_found");
    }
    const decision = decideManualPause(state.readSyncPause(), reason, source);
    if (decision.kind === "operator_required")
      throw new SyncCoordinatorApplicationError("sync_paused");
    // A manual action must never overwrite or clear a data-integrity repair pause.
    if (decision.kind === "repair_required") {
      throw new SyncCoordinatorApplicationError("sync_repair_required", {
        message: "vault requires sync repair before changing its pause state",
      });
    }
    if (decision.kind === "resume") {
      state.clearSyncPause();
    } else {
      state.pauseSync(runtime.now(), decision.reason, decision.escalate);
      // Preserve the close reason understood by existing plugin versions.
      sockets.closeAllSockets(1013, "sync paused for vault repair");
    }
    runtime.logInfo("[sync-admin]", {
      vaultId,
      action: reason === null ? "resume" : "pause",
      reason,
      at: runtime.now(),
    });
    return { syncPause: state.readSyncPause() };
  }

  return { readSyncPause, setSyncPause };
}
