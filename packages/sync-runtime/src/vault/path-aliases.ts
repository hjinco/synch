import type { SyncVaultPathAliases } from "./ports";

export const foldVaultPath = (path: string) => path.normalize("NFC").toLowerCase();

/** Cache candidate spellings for one scan or commit batch. Only storage can confirm identity. */
export function createAliasLookup(
  vault: SyncVaultPathAliases,
  paths: () => Iterable<string> | Promise<Iterable<string>>,
) {
  let spellings: Map<string, string[]> | undefined;
  return async (path: string): Promise<string | undefined> => {
    if (!vault.areSameFilePaths) return;
    if (!spellings) {
      spellings = new Map();
      for (const candidate of await paths()) {
        const key = foldVaultPath(candidate);
        const bucket = spellings.get(key) ?? [];
        bucket.push(candidate);
        spellings.set(key, bucket);
      }
    }
    for (const candidate of spellings.get(foldVaultPath(path)) ?? []) {
      if (await vault.areSameFilePaths(path, candidate)) return candidate;
    }
  };
}
