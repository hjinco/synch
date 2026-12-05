export type SyncConnectionState = "connecting" | "live" | "reconnecting";
export type LoopEvent = "start" | "stop" | "connect" | "connected" | "drain" | "retry" | "reconnect" | "idle";

export interface LoopState {
  connection: "stopped" | "starting" | SyncConnectionState;
  execution: "idle" | "draining" | "retry_wait";
  generation: number;
}

const connections = {
  connect: "connecting",
  connected: "live",
  reconnect: "reconnecting",
} as const;

const executions = { drain: "draining", retry: "retry_wait", idle: "idle" } as const;

export function transition(current: LoopState, event: LoopEvent): {
  state: LoopState;
  notify?: SyncConnectionState;
} {
  if (event === "start") {
    return current.connection === "stopped"
      ? { state: { connection: "starting", execution: "idle", generation: current.generation + 1 } }
      : { state: current };
  }
  // Late completions cannot reactivate a stopped loop.
  if (current.connection === "stopped") return { state: current };
  if (event === "stop") {
    return { state: { ...current, connection: "stopped", execution: "idle" } };
  }
  if (event === "drain" || event === "retry" || event === "idle") {
    return { state: { ...current, execution: executions[event] } };
  }
  const connection = connections[event];
  if (connection === current.connection) return { state: current };
  return { state: { ...current, connection }, notify: connection };
}
