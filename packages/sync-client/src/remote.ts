// Vault key wrapping and password policy live in @synch/vault-crypto (shared
// with the API's public pages); re-exported so this facade stays complete.
export * from "@synch/vault-crypto/crypto";
export * from "@synch/vault-crypto/kdf";
export * from "@synch/vault-crypto/password-policy";
export * from "./remote-vault/client";
export {
  type CreateRemoteVaultInput,
  type BootstrapRemoteVaultInput,
  RemoteVaultInputError,
  type RemoteVaultInputFailure,
} from "./remote-vault/input";
export * from "./remote-vault/manager";
export * from "./remote-vault/types";
export * from "./access";
export * from "./sharing/client";
export * from "./sharing/manager";
