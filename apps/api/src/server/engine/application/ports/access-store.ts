import type { SyncAccessRevocation } from "../../domain/access/decisions";

export interface SyncAccessStore {
  readRevocations(): SyncAccessRevocation[];
  writeRevocation(revocation: SyncAccessRevocation): void;
  deleteRevocation(key: string): void;
  prune(now: number): void;
}
