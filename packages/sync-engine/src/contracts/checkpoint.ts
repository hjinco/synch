export type CheckpointInput =
  | { kind: "push"; current: number; accepted: readonly number[] }
  | { kind: "pull"; current: number; window: readonly number[]; deferred: readonly number[]; target: number | null };

export interface Checkpoint {
  cursor: number;
  needsPull: boolean;
}
