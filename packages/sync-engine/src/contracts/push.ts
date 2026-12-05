import type { LocalEntry, LocalFileStat, MutationOp } from "./entries";

export interface PushInput {
  candidates: readonly { entryId: string; blocked: boolean }[];
  deferred: readonly string[];
  inFlight: readonly string[];
  limit: number;
  priority: boolean;
}

export interface BatchReadiness {
  ready: number;
  timerExpired: boolean;
  preparationFinished: boolean;
  waitingForMemory: boolean;
}

export interface MutationContent {
  op: MutationOp;
  baseRevision: number;
  blobId: string | null;
  baseBlobId: string | null;
  hash: string | null;
  baseHash: string | null;
}

export interface PushPlan {
  loadRegular: boolean;
  entryIds: string[];
}

export interface UploadInput {
  mutation: MutationContent;
  path: string;
  local: LocalEntry | null;
  stat: LocalFileStat | null;
  oversized: boolean;
}

export interface UploadPlan {
  reuseBase: boolean;
  blockOversized: boolean;
}

export interface RejectionInput {
  mutation: MutationContent;
  code: string;
  expected: number | null;
  received: number | null;
}

export interface RejectionPlan {
  forgetBlob: boolean;
  action: "stale" | "conflict" | "replace-base" | "fail";
}
