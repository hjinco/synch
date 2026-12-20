import { parseBunServerConfig, type BunBlobConfig } from "./config";
import { serveBun } from "../../runtimes/bun/server";
import { shutdownBunServer } from "../../runtimes/bun/shutdown";
import { LocalDiskBlobObjectStorage } from "../../runtimes/bun/local-disk-object-storage";
import { S3BlobObjectStorage } from "../../runtimes/bun/s3-object-storage";
import type { BlobObjectStorage } from "../../../server/modules/sync";
import { createBunRuntime } from "./application";

function createBlobStorage(config: BunBlobConfig): BlobObjectStorage {
  if (config.kind === "s3") {
    return new S3BlobObjectStorage({
      endpoint: config.endpoint,
      bucket: config.bucket,
      region: config.region,
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    });
  }
  return new LocalDiskBlobObjectStorage(config.directory);
}

async function main(): Promise<void> {
  const config = parseBunServerConfig(process.env);
  const blobStorage = createBlobStorage(config.blob);
  if (blobStorage instanceof LocalDiskBlobObjectStorage) await blobStorage.initialize();
  const runtime = await createBunRuntime({
    dataDir: config.dataDir,
    publicUrl: config.publicUrl,
    corsOrigin: config.corsOrigin,
    betterAuthSecret: config.betterAuthSecret,
    authAllowedEmails: config.authAllowedEmails,
    googleClientId: config.googleClientId,
    googleClientSecret: config.googleClientSecret,
    githubClientId: config.githubClientId,
    githubClientSecret: config.githubClientSecret,
    emailAndPassword: config.emailAndPassword,
    oidc: config.oidc,
    syncTokenSecret: config.syncTokenSecret,
    syncTokenTtlSeconds: config.syncTokenTtlSeconds,
    versionHistoryRetentionDays: config.versionHistoryRetentionDays,
    blobStorage,
  });

  const server = serveBun({
    runtime: () => runtime,
    port: config.port,
    hostname: config.host,
    requestTimeoutMs: config.requestTimeoutMs,
  });

  console.log(`[self-host] listening on ${config.host}:${config.port}, data dir ${config.dataDir}`);

  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownPromise) {
      return;
    }

    console.log(`[self-host] received ${signal}, draining active requests`);
    shutdownPromise = shutdownBunServer({
      server,
      dispose: runtime.dispose,
    })
      .then((result) => {
        if ("error" in result) throw result.error;
        if (result.forced) {
          console.error(
            "[self-host] graceful shutdown timed out, terminated remaining connections",
          );
        }
      })
      .catch((error: unknown) => {
        console.error("[self-host] shutdown failed", error);
        // A stalled operation may still own SQLite and keep the event loop alive.
        process.exit(1);
      });
  };
  // Repeated signals must join the same bounded shutdown while uploads drain.
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  console.error("[self-host] failed to start", error);
  process.exit(1);
});
