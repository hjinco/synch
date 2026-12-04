import { type KeyTransferEnvelope } from "./key-transfer-format";
export { isTransferPublicKey, type KeyTransferEnvelope, } from "./key-transfer-format";
export type KeyTransferContext = {
    requestId: string;
    vaultId: string;
    userId: string;
    accessVersion: number;
};
/** Only the recipient stores the request-specific private seed. */
export declare function createKeyTransferReceiver(): {
    publicKey: string;
    privateKey: string;
};
/** Compare this full code with the recipient through a separate trusted channel. */
export declare function keyTransferVerificationCode(publicKey: string, context: KeyTransferContext): Promise<string>;
export declare function encryptVaultKeyForReceiver(key: Uint8Array, publicKey: string, context: KeyTransferContext): Promise<KeyTransferEnvelope>;
export declare function decryptTransferredVaultKey(envelope: KeyTransferEnvelope, privateKey: string, context: KeyTransferContext): Promise<Uint8Array>;
