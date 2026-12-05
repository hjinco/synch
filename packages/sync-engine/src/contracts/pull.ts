export interface ManagedEntry {
  path: string;
  entryId: string;
  updatedSeq: number;
}

export interface PullCandidate {
  entryId: string;
  updatedSeq: number;
  ownerId: string | null;
  moved: boolean;
  preferLatest: boolean;
}

export interface PullInput {
  entries: readonly PullCandidate[];
  finalWindow: boolean;
}

export type PullDecision = "apply" | "defer" | "supersede" | "conflict";

export interface PullAction {
  decision: PullDecision;
  ifReserved: "supersede" | "conflict";
}
