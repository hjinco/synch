import { describe, expect, it } from "bun:test";
import { SyncCoordinatorApplicationError, VaultAccessError } from "../../../engine";
import { mapSyncCoordinatorApplicationError } from "./error-mapper";

describe("mapSyncCoordinatorApplicationError", () => {
	it("includes code, error, and message for sync_paused", async () => {
		const res = mapSyncCoordinatorApplicationError(
			new SyncCoordinatorApplicationError("sync_paused"),
		);
		expect(res?.status).toBe(503);
		expect(await res?.json()).toEqual({
			code: "sync_paused",
			error: "sync_paused",
			message: "vault sync is temporarily paused for repair",
		});
	});

	it("includes code, error, and message for quota_exceeded", async () => {
		const res = mapSyncCoordinatorApplicationError(
			new SyncCoordinatorApplicationError("quota_exceeded", { message: "storage limit reached" }),
		);
		expect(res?.status).toBe(413);
		expect(await res?.json()).toEqual({
			code: "quota_exceeded",
			error: "quota_exceeded",
			reason: "quota_exceeded",
			message: "storage limit reached",
		});
	});

	it.each(["sharing_suspended", "vault_access_denied"] as const)(
		"returns %s alongside the legacy forbidden error",
		async (code) => {
			const res = mapSyncCoordinatorApplicationError(new VaultAccessError(403, code, "internal detail"));
			expect(res?.status).toBe(403);
			expect(await res?.json()).toEqual({ code, error: "forbidden", message: "vault access denied" });
		},
	);
});
