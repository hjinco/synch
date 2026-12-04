import type { VaultInactivityNotice } from "./retention-types";

export interface RetentionEmailQueue {
	enqueueDeletionNotice(input: {
		vaultId: string;
		deletedAt: number;
		notice: VaultInactivityNotice;
	}): Promise<void>;
}
