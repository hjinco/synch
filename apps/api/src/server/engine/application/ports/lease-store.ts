import type { RevisionRef } from "../../domain/transfers/download";

export type ReadLease = RevisionRef & {
  readId: string;
  localVaultId: string;
  userId: string;
  expiresAt: number;
};

export interface LeaseStore {
  referencesRevision(ref: RevisionRef, now: number): boolean;
  findRead(readId: string): ReadLease | null;
  insertRead(lease: ReadLease): boolean;
  renewRead(readId: string, expiresAt: number, now: number): boolean;
  /** Called only after checking ownership of an upload or read. */
  closePin(transferId: string, now: number, direction: "upload" | "read"): string | null;
}
