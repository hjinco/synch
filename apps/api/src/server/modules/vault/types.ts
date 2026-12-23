export type VaultKeyWrapperKind = "password" | "member" | "recovery";

export type VaultKeyDerivationMetadata = {
  name: string;
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  salt: string;
};

export type VaultKeyWrapMetadata = {
  algorithm: string;
  nonce: string;
  ciphertext: string;
};

export type VaultKeyEnvelope = {
  binding?: { vaultId: string; userId: string };
  version: number;
  keyVersion: number;
  kdf: VaultKeyDerivationMetadata;
  wrap: VaultKeyWrapMetadata;
};

export type VaultKeyWrapperInput = {
  kind: VaultKeyWrapperKind;
  envelope: VaultKeyEnvelope;
};

export type VaultRecord = {
  id: string;
  organizationId: string;
  name: string;
  activeKeyVersion: number;
  createdAt: Date;
  deletedAt: Date | null;
  purgeStatus: "queued" | "running" | "failed" | null;
  purgeError: string | null;
  storageUsedBytes?: number;
  storageLimitBytes?: number;
};

export type AccessibleVaultRecord = VaultRecord & {
  sharedAt: Date | null;
  accessVersion: number;
};

export type VaultKeyWrapperRecord = {
  id: string;
  vaultId: string;
  keyVersion: number;
  kind: VaultKeyWrapperKind;
  userId: string | null;
  envelope: VaultKeyEnvelope;
  createdAt: Date;
  revokedAt: Date | null;
};

export type VaultBootstrapRecord = {
  vault: VaultRecord;
  wrappers: VaultKeyWrapperRecord[];
};

export type VaultPurgeResult = {
  vaultId: string;
  deletionStatus: NonNullable<VaultRecord["purgeStatus"]> | "deleted";
};

export interface VaultListOptions {
  includeDeleting?: boolean;
  organizationId?: string;
}
