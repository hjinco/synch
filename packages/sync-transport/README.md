# `@synch/sync-transport`

Both the service client and sync runtime use this package for HTTP, token
types, vault access errors and host timers. Sharing the error classes lets
the runtime recognize access failures raised during token issuance.

The host supplies authentication. To use the built-in request adapter, pass
the resulting access object into the runtime options.

```ts
import { createSyncAccess } from "@synch/sync-transport/access";

const access = createSyncAccess({
  httpClient,
  getApiBaseUrl,
  getSyncToken: () => tokenManager.getTokenForActiveRemoteVault(),
  invalidateSyncToken: () => tokenManager.clear(),
});
```

The runtime calls `access.getSyncToken()` for realtime sessions and
`access.authorizedRequests.request()` for blob transfers. On HTTP 401 the
adapter invalidates the token and retries once. Each attempt runs the caller's
`beforeRequest` check after obtaining the token.

Run `pnpm -C packages/sync-transport test --run` from the workspace root.
