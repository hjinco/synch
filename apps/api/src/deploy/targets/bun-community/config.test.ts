import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";

import {
  MissingOidcVariablesError,
  parseOidcProviderConfig,
} from "../../../server/modules/auth/oidc/config";
import { parseBunServerConfig } from "./config";

const requiredEnv = {
  BETTER_AUTH_SECRET: "auth-secret",
  AUTH_ALLOWED_EMAILS: "owner@example.com",
  SYNC_TOKEN_SECRET: "sync-secret",
};

const fullOidcEnv = {
  OIDC_DISCOVERY_URL: "https://idp.example.com/oidc",
  OIDC_CLIENT_ID: "test-client-id",
  OIDC_CLIENT_SECRET: "test-client-secret",
};

describe("Bun server config", () => {
  it("preserves literal dollar signs and environment overrides in local Node .env files", () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "synch-config-"));
    try {
      writeFileSync(
        path.join(cwd, ".env"),
        "LOCAL_SECRET=before$SYNCH_SUFFIX\nSYNCH_SUFFIX=file\n",
      );
      const preload = fileURLToPath(new URL("../../../../scripts/load-env.mjs", import.meta.url));
      const output = execFileSync(
        "bun",
        [
          "--no-env-file",
          "--preload",
          preload,
          "-e",
          "console.log(process.env.LOCAL_SECRET, process.env.SYNCH_SUFFIX)",
        ],
        { cwd, env: { ...process.env, SYNCH_SUFFIX: "parent" }, encoding: "utf8" },
      );
      expect(output.trim()).toBe("before$SYNCH_SUFFIX parent");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("applies Bun server defaults", () => {
    const config = parseBunServerConfig(requiredEnv);

    expect(config).toMatchObject({
      host: "0.0.0.0",
      port: 8787,
      dataDir: "./data",
      publicUrl: "http://localhost:8787",
      blob: { kind: "disk", directory: "./data/blobs" },
      emailAndPassword: "enabled",
      versionHistoryRetentionDays: 1,
      requestTimeoutMs: 300_000,
    });
    expect(config.oidc).toBeUndefined();
  });

  it("validates version history retention in whole days", () => {
    for (const days of [1, 30, 90, 36500]) {
      expect(
        parseBunServerConfig({ ...requiredEnv, VERSION_HISTORY_RETENTION_DAYS: String(days) })
          .versionHistoryRetentionDays,
      ).toBe(days);
    }
    for (const value of ["", " ", "0", "-1", "1.5", "NaN", "Infinity", "36501"]) {
      expect(() =>
        parseBunServerConfig({ ...requiredEnv, VERSION_HISTORY_RETENTION_DAYS: value }),
      ).toThrow();
    }
  });

  it("keeps request timeouts finite and below staged GC expiry", () => {
    expect(parseBunServerConfig({ ...requiredEnv, REQUEST_TIMEOUT_MS: "900000" })).toMatchObject({
      requestTimeoutMs: 900_000,
    });
    for (const value of ["0", "-1", "1500001", "NaN"]) {
      expect(() => parseBunServerConfig({ ...requiredEnv, REQUEST_TIMEOUT_MS: value })).toThrow();
    }
  });

  it("validates and returns an S3 configuration", () => {
    const config = parseBunServerConfig({
      ...requiredEnv,
      BLOB_STORAGE: "S3",
      S3_ENDPOINT: "https://storage.example.com",
      S3_BUCKET: "synch",
      S3_ACCESS_KEY_ID: "access-key",
      S3_SECRET_ACCESS_KEY: "secret-key",
    });

    expect(config.blob).toEqual({
      kind: "s3",
      endpoint: "https://storage.example.com",
      bucket: "synch",
      region: undefined,
      accessKeyId: "access-key",
      secretAccessKey: "secret-key",
    });
  });

  it("rejects invalid ports and incomplete S3 settings before startup", () => {
    expect(() => parseBunServerConfig({ ...requiredEnv, PORT: "70000" })).toThrow();
    expect(() => parseBunServerConfig({ ...requiredEnv, BLOB_STORAGE: "s3" })).toThrow();
  });

  it("rejects an incomplete OIDC configuration before startup", () => {
    let caught: unknown;
    try {
      parseBunServerConfig({
        ...requiredEnv,
        OIDC_DISCOVERY_URL: fullOidcEnv.OIDC_DISCOVERY_URL,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MissingOidcVariablesError);
    expect((caught as MissingOidcVariablesError).missing).toEqual([
      "OIDC_CLIENT_ID",
      "OIDC_CLIENT_SECRET",
    ]);
  });

  it("requires AUTH_ALLOWED_EMAILS when password auth is enabled (the default)", () => {
    const { AUTH_ALLOWED_EMAILS: _omit, ...envWithoutAllowedEmails } = requiredEnv;

    expect(() => parseBunServerConfig(envWithoutAllowedEmails)).toThrow();
  });

  it("starts without AUTH_ALLOWED_EMAILS when password auth is disabled", () => {
    const { AUTH_ALLOWED_EMAILS: _omit, ...envWithoutAllowedEmails } = requiredEnv;

    const config = parseBunServerConfig({
      ...envWithoutAllowedEmails,
      AUTH_EMAIL_PASSWORD: "disabled",
    });

    // Absence must be representable as `undefined`, not collapsed into "" --
    // otherwise "not configured" and "configured but empty" become the same
    // value, which is exactly the ambiguity a later refactor could turn into
    // a security bug.
    expect(config.authAllowedEmails).toBeUndefined();
    expect(config.emailAndPassword).toBe("disabled");
  });

  it("rejects AUTH_EMAIL_PASSWORD values other than enabled or disabled", () => {
    expect(() =>
      parseBunServerConfig({ ...requiredEnv, AUTH_EMAIL_PASSWORD: "sometimes" }),
    ).toThrow();
  });

  it("resolves an OidcProviderConfig from a full OIDC env set", () => {
    const config = parseBunServerConfig({ ...requiredEnv, ...fullOidcEnv });

    expect(config.oidc).toEqual(
      parseOidcProviderConfig({
        discoveryUrl: fullOidcEnv.OIDC_DISCOVERY_URL,
        clientId: fullOidcEnv.OIDC_CLIENT_ID,
        clientSecret: fullOidcEnv.OIDC_CLIENT_SECRET,
      }),
    );
  });
});
