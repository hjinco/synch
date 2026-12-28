import { checkBorrowedBudget, runtimeBudget, SyncContentRuntime } from "./content/runtime";
import { SyncRealtimeClient } from "./transport/realtime/client";
import { SyncRuntime as WasmRuntime } from "./wasm/bindings.js";
import type { SyncEngineDeps } from "./host/platform";
import { createRuntimeHost } from "./host/index";

/** Local aggregates from the engine's shared byte budget. */
export interface AdmissionMetrics {
  peakChargedBytes: number;
  peakRetainedBytes: number;
  peakPendingAdmissions: number;
  peakLegacyOverageBytes: number;
  peakExclusiveOverageBytes: number;
  admissionGrants: number;
  admissionWaits: number;
  admissionCancellations: number;
  cacheEvictions: number;
  local?: {
    scanFiles: number;
    scanBytes: number;
    scanReadMs: number;
    scanDigestMs: number;
    cpuChanges: number;
    diskChanges: number;
  };
  planning?: {
    calls: number;
    bytes: number;
    discardedBytes: number;
    peakReadBytes: number;
    windowChanges: number;
  };
  scheduling?: {
    peakCpuJobs: number;
    peakDiskReads: number;
    peakHttpRequests: number;
    peakBulkHttpRequests: number;
    peakBulkPayloads: number;
    peakProtectedPayloads: number;
    peakWaitingPayloads: number;
    targetChanges: number;
    handoffs?: number;
  };
  stageTimings?: Record<"cpu" | "disk" | "readAndHash" | "http", {
    calls: number;
    waitMs: number;
    serviceMs: number;
  }>;
}

// Keep wasm-bindgen memory management out of the operations used by SyncRuntime.
export type SyncEngine = Omit<WasmRuntime, "free" | typeof Symbol.dispose>;

export function createSyncEngine(deps: SyncEngineDeps): SyncEngine {
  const { host, content } = createEngineHost(deps, SyncContentRuntime);
  const engine = new WasmRuntime(host, content[runtimeBudget]);
  const trace = deps.trace;
  if (!trace) return engine;

  let detach: (() => void) | undefined;
  let unsubscribe: (() => void) | undefined;
  let closed = false;
  const record = (active: boolean) => {
    if (closed) return;
    try {
      engine.setRecording(active);
      detach?.();
      detach = active ? trace.attachTrace(engine) : undefined;
    } catch {
      // A failed recorder cannot prevent startup, release or sync.
      detach = undefined;
      engine.setRecording(false);
    }
  };
  try {
    unsubscribe = trace.onRecordingChange(record);
    if (trace.recording) record(true);
  } catch {
    record(false);
  }
  const release = host.release.bind(host);
  host.release = () => {
    if (detach) record(false);
    closed = true;
    try { unsubscribe?.(); } catch { /* The runtime still needs to close. */ }
    return release();
  };
  return engine;
}

export function createEngineHost(deps: SyncEngineDeps, Content: typeof SyncContentRuntime) {
  const { contentRuntime, maxBytesInFlight } = deps;
  if (contentRuntime) checkBorrowedBudget(contentRuntime[runtimeBudget], maxBytesInFlight);
  const content = contentRuntime ?? new Content({ maxBytesInFlight, adaptiveProfile: deps.adaptiveProfile });
  const client = new SyncRealtimeClient({
    create: (url, protocols) => deps.createWebSocket
      ? deps.createWebSocket(url, protocols)
      : new WebSocket(url, protocols),
  });
  const host = createRuntimeHost(deps, content, client, async () => {
    if (!contentRuntime) await content.dispose();
  });
  return { host, content };
}
