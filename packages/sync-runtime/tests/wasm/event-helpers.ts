import { createTestContentRuntime } from "../support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../support/fixtures/sync";
import { testEvents, type LocalEventDeps } from "../support/events";

export function createRecorder(
  store: NonNullable<ReturnType<LocalEventDeps["getSyncStore"]>>,
  options: Partial<LocalEventDeps> = {},
) {
  return testEvents({
    getSyncStore: () => store,
    contentRuntime: options.contentRuntime ?? createTestContentRuntime(),
    getRemoteVaultKey: () => TEST_VAULT_KEY,

    ...options,
  });
}
