import { createVault } from "@synch/sync-testkit/account";
import { suiteAccount } from "../../harness/server";

export const MiB = 1024 ** 2;
export const scratch = 36 * MiB - 4 * (8 * MiB + 32);

// Share a login within one suite, but isolate every transfer in its own vault.
export function transferFixture() {
  const account = suiteAccount();
  return async () => {
    const { baseUrl, cookie, bearer } = account();
    const remote = await createVault(baseUrl, cookie);
    return { baseUrl, bearer, cookie, remote };
  };
}
