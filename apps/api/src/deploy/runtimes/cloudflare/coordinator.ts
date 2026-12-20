import {
  createCoordinatorApplication,
  type CoordinatorApplicationConfig,
} from "../../../server/composition/coordinator";
import type { CloudflareRuntimeEnv } from "./config";
import { createDb } from "./app-db";
import { R2BlobObjectStorage } from "./r2-object-storage";
import { CoordinatorMaintenanceScheduler } from "./maintenance-scheduler";
import { CoordinatorSocketService } from "./durable-object-service";
import { DurableCoordinatorStorage } from "./durable-object-storage";
import { DurableObjectCoordinatorStorageHandle } from "./storage-handle";

export type CoordinatorPolicyFactory = (db: ReturnType<typeof createDb>) => Pick<
  CoordinatorApplicationConfig,
  "policyReader" | "configuredLimits"
> & {
  databaseLimitBytes?: number;
};

export function createCoordinatorRuntime(
  ctx: DurableObjectState,
  env: CloudflareRuntimeEnv,
  createPolicy: CoordinatorPolicyFactory,
) {
  // Only this exact liveness probe can be answered during hibernation.
  // Legacy request IDs and all vault operations still reach the message handler.
  ctx.setWebSocketAutoResponse(
    new WebSocketRequestResponsePair(
      JSON.stringify({ type: "heartbeat", requestId: "heartbeat" }),
      JSON.stringify({ type: "heartbeat_ack", requestId: "heartbeat" }),
    ),
  );
  const db = createDb(env.DB);
  const storage = new DurableCoordinatorStorage(ctx);
  const storageHandle = new DurableObjectCoordinatorStorageHandle(ctx.storage);
  const socketService = new CoordinatorSocketService(ctx);
  const maintenanceScheduler = new CoordinatorMaintenanceScheduler(ctx);
  const application = createCoordinatorApplication(
    {
      db,
      storage,
      storageHandle,
      blobStorage: new R2BlobObjectStorage(env.SYNC_BLOBS),
      socketGateway: socketService,
      socketHandshake: socketService,
      socketCounter: { count: () => ctx.getWebSockets().length },
      maintenanceScheduler,
    },
    {
      // Community deployments can run on Workers Free.
      databaseLimitBytes: 1_000_000_000,
      ...createPolicy(db),
      syncTokenSecret: env.SYNC_TOKEN_SECRET,
      syncTokenTtlSeconds: env.SYNC_TOKEN_TTL_SECONDS,
    },
  );
  const ready = ctx.blockConcurrencyWhile(async (): Promise<void> => {
    await storage.migrate();
    socketService.revalidateSockets();
    // Pick up self-hosted policy changes for existing vaults. Local only and
    // a no-op unless the limits changed, so it is safe on every wake.
    await application.prepareStoredVault();
    await maintenanceScheduler.ensureArmed();
  });

  return {
    app: application.app,
    authorizeSyncAccess: application.authorizeSyncAccess,
    services: application.services,
    socketMessageHandler: application.socketMessageHandler,
    socketGateway: socketService,
    ready,
  };
}
