import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { LocalDiskBlobObjectStorage } from "../../src/deploy/runtimes/node/local-disk-object-storage";
import { NodeSocketGateway } from "../../src/deploy/runtimes/node/node-service";
import { integrationChecks } from "../helpers/v3-integration-checks";
import { verifyRestart } from "../helpers/v3-recovery";
import { hello } from "../helpers/v3-socket";
import { bootSubprocessServer, killAndWaitForExit, signUpAndCreateVault } from "./harness";
import { nodeDevice, setup, setupWithMaintenance } from "./v3-fixture";

integrationChecks(setup, {
	withMaintenance: setupWithMaintenance,
	storage: LocalDiskBlobObjectStorage.prototype,
	gateway: NodeSocketGateway.prototype,
});

it("resumes leases, writes and receipts after the Node process is killed", { timeout: 30_000 }, async () => {
	const dataDir = mkdtempSync(join(tmpdir(), "synch-v3-recovery-"));
	onTestFinished(() => rmSync(dataDir, { recursive: true, force: true }));
	const first = await bootSubprocessServer(dataDir);
	onTestFinished(() => killAndWaitForExit(first.child));
	const { sessionCookie, vaultId } = await signUpAndCreateVault(first.api);
	const owner = await nodeDevice(first, sessionCookie, vaultId);
	await verifyRestart(owner, async socket => {
		await killAndWaitForExit(first.child);
		expect((await socket.closed).code).toBe(1006);
		const second = await bootSubprocessServer(dataDir);
		onTestFinished(() => killAndWaitForExit(second.child));
		const device = await nodeDevice(second, sessionCookie, vaultId, owner.deviceId);
		return { device, socket: await hello(device) };
	});
});
