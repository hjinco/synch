import type { PasswordWrapperOptions } from "./crypto";
import type { RemoteVaultKeyDerivationMetadata } from "./types";
export declare function createArgon2idMetadata(overrides?: PasswordWrapperOptions["kdfOverrides"]): RemoteVaultKeyDerivationMetadata;
export declare function deriveWrapKey(password: string, metadata: RemoteVaultKeyDerivationMetadata): Promise<CryptoKey>;
