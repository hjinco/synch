export type ReportError = (message: string, context: Record<string, unknown>) => void;
export type ScheduleTimer = (callback: () => void, delayMs: number) => () => void;

export interface EngineRuntime {
  now: () => number;
  createSha256: () => { update(chunk: Uint8Array): void; digest(): Uint8Array };
  newId: () => string;
  scheduleTimer: ScheduleTimer;
  reportError: ReportError;
  logInfo: (message: string, context: Record<string, unknown>) => void;
}
