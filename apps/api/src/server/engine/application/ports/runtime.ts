export type ReportError = (message: string, context: Record<string, unknown>) => void;
export type ScheduleTimer = (callback: () => void, delayMs: number) => () => void;

export interface EngineRuntime {
	now: () => number;
	newId: () => string;
	scheduleTimer: ScheduleTimer;
	reportError: ReportError;
	logInfo: (message: string, context: Record<string, unknown>) => void;
}
