export type NewUpload = {
  transferId: string;
  localVaultId: string;
  userId: string;
  mutationId: string;
  baseRevision: number;
  requestHash: Uint8Array;
  rootId: string;
  entryId: string;
  memberKind: "block" | "page" | null;
  expectedMembers: number;
  expiresAt: number;
};

export type InitialUpload = NewUpload &
  ({ phase: "open"; missingCount: 1 } | { phase: "sealed"; missingCount: 0 });

export type Upload = NewUpload & {
  phase: "open" | "sealed" | "committed" | "closed";
  declaredMembers: number;
  missingCount: number;
};

export type UploadProgress = {
  declared?: number;
  missing?: number;
  sealBlock?: boolean;
  expiresAt?: number;
};

export interface UploadStore {
  commit(transferId: string, now: number): void;
  writerForMutation(
    localVaultId: string,
    mutationId: string,
  ): { transferId: string; expiresAt: number } | null;
  writerForObject(blobId: string, generation: string, rootGeneration: string): Upload | null;
  read(transferId: string): Upload | null;
  writers(input: NewUpload): { transferId: string; expiresAt: number }[];
  insert(input: InitialUpload): boolean;
  progress(transferId: string, delta: UploadProgress): void;
  renew(transferId: string, expiresAt: number): void;
  seal(transferId: string, expiresAt: number): void;
  previousPage(rootId: string, pageId: string): { id: string; members: number } | null;
}
