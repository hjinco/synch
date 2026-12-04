export declare const TRANSFER_VERSION = 2;
export declare const TRANSFER_ALGORITHM = "x-wing-aes-256-gcm";
export declare const ENCAPSULATION_BYTES = 1120;
export declare const IV_BYTES = 12;
export type KeyTransferEnvelope = {
    version: typeof TRANSFER_VERSION;
    algorithm: typeof TRANSFER_ALGORITHM;
    ciphertext: string;
};
export declare function isTransferPublicKey(value: string): boolean;
export declare function isTransferCiphertext(value: string): boolean;
