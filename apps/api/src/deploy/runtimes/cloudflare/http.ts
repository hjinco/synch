import type { ApiApplicationConfig } from "../../../server/composition/api";
import { WorkerCoordinatorClient } from "./worker-upload";
import { logServerError } from "../../../server/platform/logging";
import { createDb } from "./app-db";
import { R2BlobObjectStorage } from "./r2-object-storage";
import { parseCloudflareHttpConfig, type CloudflareRuntimeEnv } from "./config";

export function cloudflareHttp(
  env: CloudflareRuntimeEnv,
  request: Request,
  auth: {
    signUpAccess: "allowlist" | "open";
    emailVerification: "required" | "disabled";
  },
) {
  const config = parseCloudflareHttpConfig(env, request, auth.signUpAccess);
  return {
    deps: {
      db: createDb(env.DB),
      blobStorage: new R2BlobObjectStorage(env.SYNC_BLOBS),
      coordinator: new WorkerCoordinatorClient(env),
    },
    config: {
      corsOrigin: config.corsOrigin,
      auth: {
        emailVerification: auth.emailVerification,
        baseURL: config.authBaseUrl,
        trustedOrigins: Array.from(new Set([config.publicOrigin, config.corsOrigin])),
        devMode: config.devMode,
        googleClientId: env.GOOGLE_CLIENT_ID,
        googleClientSecret: env.GOOGLE_CLIENT_SECRET,
        githubClientId: env.GITHUB_CLIENT_ID,
        githubClientSecret: env.GITHUB_CLIENT_SECRET,
        email: env.EMAIL,
        emailFrom: env.AUTH_EMAIL_FROM,
        allowedEmails: env.AUTH_ALLOWED_EMAILS,
        oidc: config.oidc,
        emailAndPassword: config.emailAndPassword,
      },
      syncTokenSecret: env.SYNC_TOKEN_SECRET,
      syncTokenTtlSeconds: env.SYNC_TOKEN_TTL_SECONDS,
    } satisfies ApiApplicationConfig,
  };
}

export function workerFetch<Bindings extends CloudflareRuntimeEnv>(
  createApp: (
    env: Bindings,
    request: Request,
  ) => {
    fetch(request: Request): Response | Promise<Response>;
  },
) {
  return async (request: Request, env: Bindings): Promise<Response> => {
    try {
      return await createApp(env, request).fetch(request);
    } catch (error) {
      logServerError("fetch", error, request);
      return Response.json(
        { error: "internal_error", message: "unexpected server error" },
        { status: 500 },
      );
    }
  };
}
