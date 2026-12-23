import type { MaintenanceJobKey } from "../../domain/vault-health/deadlines";
/** A deadline reader runs synchronously with the durable job update when
 * concurrent writes can change the next deadline during the handler. */
export type MaintenanceJobHandler = (now: number) => Promise<number | null | (() => number | null)>;
export type MaintenanceJobHandlers = Record<MaintenanceJobKey, MaintenanceJobHandler>;

export interface MaintenanceScheduler {
  defer(key: MaintenanceJobKey, dueAt: number, now?: number): Promise<void>;
}

export interface MaintenanceJobStore {
  enqueueEarlier(key: MaintenanceJobKey, dueAt: number, now: number): boolean;
}

export interface MaintenanceRunner {
  ensureArmed(): Promise<void>;
  drain(handlers: MaintenanceJobHandlers, readTime?: () => number): Promise<void>;
}
