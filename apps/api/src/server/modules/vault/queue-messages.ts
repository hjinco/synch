import type { VaultInactivityNotice } from "./retention/types";

export type VaultRetentionEmailMessage = {
  type: "vault_retention_email";
  vaultId: string;
  deletedAt: number;
  notice: VaultInactivityNotice;
};
