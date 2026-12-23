export type MutationReceipt = {
  localVaultId: string;
  mutationId: string;
  userId: string;
  entryId: string;
  requestHash: Uint8Array;
  uploadRequestHash: Uint8Array | null;
  restoreSourceRevision: number | null;
  revision: number;
  cursor: number;
  expiresAt: number;
};

export interface ReceiptStore {
  read(localVaultId: string, mutationId: string, now: number): MutationReceipt | null;
  readMany(
    localVaultId: string,
    mutationIds: readonly string[],
    now: number,
  ): Map<string, MutationReceipt>;
  saveMany(receipts: readonly MutationReceipt[], now: number): void;
}
