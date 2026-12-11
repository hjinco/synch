import type { MaintenanceJobKey } from "../../domain/vault-health/deadlines";
export type MaintenanceJobHandler = (now: number) => Promise<number | null>;
export type MaintenanceJobHandlers = Record<MaintenanceJobKey, MaintenanceJobHandler>;

export interface MaintenanceScheduler {
	defer(key: MaintenanceJobKey, dueAt: number, now?: number): Promise<void>;
}

export interface MaintenanceJobStore {
	enqueueEarlier(key: MaintenanceJobKey, dueAt: number, now: number): boolean;
}

export interface MaintenanceRunner {
	ensureArmed(): Promise<void>;
	drain(handlers: MaintenanceJobHandlers, now?: number): Promise<void>;
}
