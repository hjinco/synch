import { afterEach, expect, it, vi } from "bun:test";
import { createTestRuntime } from "../../../../../test/helpers/coordinator/engine-runtime";
import { closeAllTestSqliteCoordinators, createSqliteCoordinator } from "../../../../../test/helpers/coordinator/sqlite";
import { objectRequest, uploadPlan } from "../../../../../test/helpers/coordinator/upload-sessions";
import { author, createTestEngine } from "../../../../../test/helpers/coordinator/vault-engine";
import { createSettlementBatch } from "./settlement-batch";

afterEach(closeAllTestSqliteCoordinators);

it("commits full groups immediately and flushes the partial tail on the next turn", async () => {
	const { unitOfWork } = await createSqliteCoordinator();
	const run = vi.spyOn(unitOfWork, "run");
	const batch = createSettlementBatch(unitOfWork, createTestRuntime().scheduleTimer);
	const expected = Array.from({ length: 35 }, (_, i) => i % 2 ? "pending" as const : "stored" as const);
	const results = expected.map(value => batch(() => value));
	expect(run).toHaveBeenCalledTimes(2);
	expect(await Promise.all(results)).toEqual(expected);
	expect(run).toHaveBeenCalledTimes(3);
});

it("does not replay a group or report success when the transaction result is uncertain", async () => {
	const { unitOfWork } = await createSqliteCoordinator();
	const batch = createSettlementBatch({
		stores: unitOfWork.stores,
		run(operation) {
			unitOfWork.run(operation);
			throw new Error("lost commit result");
		},
	}, createTestRuntime().scheduleTimer);
	const settle = vi.fn(() => "stored" as const);
	const results = await Promise.allSettled([batch(settle), batch(settle)]);
	expect(settle).toHaveBeenCalledTimes(2);
	for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: new Error("lost commit result") });
});

// Hold only the settlement turn. PUTs still go through real SQLite reservations,
// generation locks, session checks and the maintenance scheduler.
async function pendingGroup(deadlines: number[]) {
	const clock = createTestRuntime();
	const turn = Promise.withResolvers<() => void>();
	const { engine, sqlite } = await createTestEngine({
		runtime: {
			...clock,
			scheduleTimer(callback, delay) {
				if (delay !== 0) return clock.scheduleTimer(callback, delay);
				turn.resolve(callback);
				return () => {};
			},
		},
	});
	const { uploads } = engine;
	const plans = deadlines.map((_, i) => uploadPlan("settle-" + i));
	for (const plan of plans) await uploads.begin(author, plan);
	const put = vi.fn(async () => "stored" as const);
	const writes = plans.map((plan, i) => uploads.put(
		{ ...author, authExpiresAt: deadlines[i] }, objectRequest(plan), { put },
	));
	const results = Promise.allSettled(writes);
	const flush = await turn.promise;
	await new Promise<void>(resolve => setImmediate(resolve));
	const { objects, uploads: sessions } = sqlite.unitOfWork.stores;
	const rows = () => plans.map(plan => objects.read(plan.root.blobId)!);
	const phases = () => plans.map(plan => sessions.read(plan.transferId)?.phase);
	return { clock, engine, sqlite, plans, put, results, flush, rows, phases };
}

it("isolates an expired session after rollback and never sends sibling ciphertext twice", async () => {
	const group = await pendingGroup([500, 150, 500]);
	expect(group.phases()).toEqual(["open", "open", "open"]);
	group.clock.advanceTo(200);
	group.flush();
	const [first, expired, last] = await group.results;
	expect(first).toMatchObject({ status: "fulfilled", value: { phase: "sealed", changed: true } });
	expect(expired).toMatchObject({ status: "rejected", reason: { message: "invalid_token" } });
	expect(last).toMatchObject({ status: "fulfilled", value: { phase: "sealed", changed: true } });
	expect(group.phases()).toEqual(["sealed", "open", "sealed"]);
	expect(group.rows().map(row => row.ioUntil !== null)).toEqual([false, true, false]);
	expect(group.put).toHaveBeenCalledTimes(3);
});

it("honors cancellation while queued without abandoning a sibling write", async () => {
	const group = await pendingGroup([Infinity, Infinity]);
	await group.engine.uploads.cancel(author, group.plans[0].transferId);
	group.flush();
	const [cancelled, peer] = await group.results;
	expect(cancelled).toMatchObject({ status: "rejected", reason: { message: "upload_closed" } });
	expect(peer).toMatchObject({ status: "fulfilled", value: { phase: "sealed", changed: true } });
	expect(group.rows().map(row => row.ioUntil)).toEqual([null, null]);
	expect(group.put).toHaveBeenCalledTimes(2);
});

it("keeps queued writes pinned through recovery and drains them before shutdown", async () => {
	const group = await pendingGroup([Infinity, Infinity]);
	const due = group.rows()[0].ioUntil!;
	group.clock.advanceTo(due);
	await group.engine.maintenance.run();
	for (const row of group.rows()) expect(row.ioUntil).toBeGreaterThan(due);
	const stopped = vi.fn();
	const shutdown = group.engine.stopMaintenance().then(stopped);
	await new Promise<void>(resolve => setImmediate(resolve));
	expect(stopped).not.toHaveBeenCalled();
	const tx = vi.spyOn(group.sqlite.handle.db, "transaction");
	group.flush();
	expect(tx).toHaveBeenCalledTimes(1);
	for (const result of await group.results) expect(result).toMatchObject({ status: "fulfilled", value: { phase: "sealed" } });
	await shutdown;
	expect(group.rows().map(row => row.ioUntil)).toEqual([null, null]);
	expect(group.put).toHaveBeenCalledTimes(2);
});
