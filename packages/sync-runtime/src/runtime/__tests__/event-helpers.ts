import { createTestContentRuntime } from "../../test-support/fixtures/content-runtime";
import { TEST_VAULT_KEY } from "../../test-support/fixtures/sync";
import { testEvents, type LocalEventDeps } from "../../test-support/events";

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
