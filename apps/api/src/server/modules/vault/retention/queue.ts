import type { VaultInactivityNotice } from "./types";

export interface RetentionEmailQueue {
  enqueueDeletionNotice(input: {
    vaultId: string;
    deletedAt: number;
    notice: VaultInactivityNotice;
  }): Promise<void>;
}
