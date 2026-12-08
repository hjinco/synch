/** The case and Unicode folding under which two spellings may name one file. Only storage can confirm identity. */
export const foldVaultPath = (path: string) => path.normalize("NFC").toLowerCase();
