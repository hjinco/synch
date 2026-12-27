import { gcWindow } from "../../../src/server/engine/domain/gc/planner";
import { runInDurableObject } from "@synch/cloudflare-test/worker";
import { env } from "cloudflare:workers";
import { expect, it } from "bun:test";
import { DurableObjectCoordinatorStorageHandle } from "../../../src/deploy/runtimes/cloudflare/storage-handle";
import { objectMembers, transfers } from "../../../src/server/db/do";
import { CoordinatorHealthStore } from "../../../src/server/engine/adapters/sqlite/health-store";
import { claimForDeletion, settleDeletion } from "../../../src/server/engine/application/gc/accounting";
import { V3_DELETE_GRACE_MS } from "../../../src/server/engine/domain/gc/policy";
import { V3_UPLOAD_IDLE_MS } from "../../../src/server/engine/domain/blobs/v3-objects";
import { blobObjectKey } from "../../../src/server/platform/blob/object-key";
import { testId } from "../../helpers/uuid";
import { block, objectFixture, page } from "../../helpers/v3/objects";

function withObjectStore(test: (fixture: ReturnType<typeof objectFixture> & {
	handle: DurableObjectCoordinatorStorageHandle;
	collect(now: number): string[];
}) => void) {
	const vaultId = crypto.randomUUID();
	const stub = env.SYNC_COORDINATOR.getByName(vaultId);
	return runInDurableObject(stub, (_instance, state) => {
		const handle = new DurableObjectCoordinatorStorageHandle(state.storage);
		const clock = { now: () => 100 };
		const fixture = objectFixture(handle, clock);
		const { work } = fixture;
		work.stores.state.ensureVaultState(vaultId, {
			storageLimitBytes: 100_000, versionHistoryRetentionDays: 1,
		});
		const collect = (now: number) => {
			const claims = work.run(stores => {
				stores.gc.expireTransfers(now, 100);
				const due = stores.gc.dueBlobIds(now, 100, now);
				return claimForDeletion(stores, due, (id, obj) => blobObjectKey(vaultId, id, obj), now, gcWindow("idle", now));
			});
			work.run(stores => settleDeletion(stores, claims));
			return claims.map(claim => claim.blobId);
		};
		test({ ...fixture, handle, collect });
	});
}

it("collects tied deadlines in ID order across Durable SQLite batch boundaries", () =>
	withObjectStore(({ work, collect }) => {
		const ids = Array.from({ length: 103 }, (_, i) => testId(`tie-${i}`)).sort();
		work.run(({ blobs, state }) => {
			for (const id of ids.toReversed()) blobs.persistStage(id, { now: 1, sizeBytes: 1, deleteAfter: 200 });
			state.adjustStorageUsedBytes(ids.length);
		});
		expect(collect(200)).toEqual(ids.slice(0, 100));
		expect(collect(200)).toEqual(ids.slice(100));
		expect(work.stores.state.readStorageUsedBytes()).toBe(0);
	}));

it("resumes a shared page across GC passes on Durable SQLite with a full 100-object settlement", () =>
	withObjectStore(({ work, start, read, collect, handle }) => {
		const health = new CoordinatorHealthStore(handle, { count: () => 0 });
		const liveCount = () => health.readHealthSnapshot(100, 0)?.liveBlobCount;
		expect(liveCount()).toBe(0);
		const m = crypto.randomUUID();
		const n = crypto.randomUUID();
		const p = crypto.randomUUID();
		const ids = Array.from({ length: 101 }, () => crypto.randomUUID()).sort();
		const first = start(m, "page", 1);
		first.attach(m, [page(p, ids.length)]);
		first.attach(p, ids.map(id => block(id)));
		for (const id of ids) first.confirm(id);
		first.confirm(p);
		const second = start(n, "page", 1);
		second.attach(n, [page(p, "reuse")]);
		expect(work.stores.state.readStorageUsedBytes()).toBe(104 * 64);
		expect(work.stores.gc.nextDeadline(100)).toBe(100 + V3_UPLOAD_IDLE_MS);
		first.close();
		expect(collect(100)).toEqual([m]);
		expect(read(p)?.state).toBe("live");
		expect(liveCount()).toBe(102);
		second.close();
		expect(collect(100)).toEqual([n]);
		expect(liveCount()).toBe(101);
		const due = 100 + V3_DELETE_GRACE_MS;
		expect(collect(due)).toEqual([]);
		expect(read(p)?.state).toBe("deleting");
		expect(read(ids[100])?.state).toBe("live");
		expect(liveCount()).toBe(1);
		expect(collect(due + 1)).toEqual([p]);
		expect(liveCount()).toBe(0);
		expect(collect(due + V3_DELETE_GRACE_MS)).toEqual(ids.slice(0, 100));
		expect(collect(due + V3_DELETE_GRACE_MS + 1)).toEqual(ids.slice(100));
		expect(work.stores.state.readStorageUsedBytes()).toBe(0);
		expect(liveCount()).toBe(0);
		expect(work.stores.gc.nextDeadline(due + V3_DELETE_GRACE_MS + 1)).toBeNull();
	}));

it("rolls back earlier chunks on a late object conflict and accepts all 256 children on retry", () =>
	withObjectStore(({ start, work }) => {
		const root = crypto.randomUUID();
		const ids = Array.from({ length: 257 }, () => crypto.randomUUID()).sort();
		const existing = ids.pop()!;
		start(existing, null, 0);
		const upload = start(root, "block", ids.length);
		const children = ids.map(id => block(id));
		const conflict = [...children.slice(0, -1), block(existing)];
		expect(() => upload.attach(root, conflict)).toThrow("object_conflict");
		expect(work.stores.objects.readMany(ids).size).toBe(0);
		expect(work.stores.state.readStorageUsedBytes()).toBe(2 * 64);
		expect(work.stores.uploads.read(upload.transferId)).toMatchObject({ declaredMembers: 0, missingCount: 1 });
		upload.attach(root, children);
		expect(work.stores.objects.batch(root, 0).map(row => row.blobId)).toEqual(ids);
		expect(work.stores.state.readStorageUsedBytes()).toBe(258 * 64);
		expect(work.stores.uploads.read(upload.transferId)).toMatchObject({ declaredMembers: 256, missingCount: 257 });
	}));

it("rolls back a duplicate edge after a fresh reservation and accepts a corrected batch", () =>
	withObjectStore(({ start, read, work, handle }) => {
		const m = crypto.randomUUID();
		const [a, b] = [crypto.randomUUID(), crypto.randomUUID()].sort();
		const upload = start(m, "block", 3);
		upload.attach(m, [block(a)]);
		upload.confirm(a);
		const progress = () => handle.db.select().from(transfers).get();
		const before = progress();
		expect(() => upload.attach(m, [block(b), block(a, "reuse")], 1)).toThrow(/UNIQUE constraint failed.*object_members/);
		expect(progress()).toEqual(before);
		expect(read(b)).toBeNull();
		expect(handle.db.select().from(objectMembers).all()).toHaveLength(1);
		expect(work.stores.state.readStorageUsedBytes()).toBe(2 * 64);
		upload.attach(m, [block(b)], 1);
		expect(progress()).toMatchObject({ declaredMembers: 2, missingCount: 2 });
		expect(work.stores.state.readStorageUsedBytes()).toBe(3 * 64);
	}));

it("shares a 100-edge budget across 100 parents split over multiple SQL statements", () =>
	withObjectStore(({ start, read, work, handle, collect }) => {
		const m = crypto.randomUUID();
		const pages = Array.from({ length: 100 }, () => crypto.randomUUID()).sort();
		const blocks = [crypto.randomUUID(), crypto.randomUUID()].sort();
		const upload = start(m, "page", pages.length);
		upload.attach(m, pages.map(id => page(id, 2)));
		for (const id of pages) {
			upload.attach(id, blocks.map(b => block(b, id === pages[0] ? "new" : "reuse")));
		}
		const edgeCount = () => handle.exec<{ n: number }>("SELECT count(*) AS n FROM object_members").one().n;
		const usage = () => work.stores.state.readStorageUsedBytes();
		expect(usage()).toBe(103 * 64);
		upload.close();
		expect(collect(100)).toEqual([m]);
		expect(edgeCount()).toBe(200);
		expect(collect(100)).toEqual(pages.slice(0, 50));
		expect(edgeCount()).toBe(100);
		expect(usage()).toBe(52 * 64);
		for (const b of blocks) expect(read(b)?.deleteAfter).toBeNull();
		expect(collect(100)).toEqual(pages.slice(50));
		expect(edgeCount()).toBe(0);
		expect(usage()).toBe(2 * 64);
		expect(collect(100)).toEqual(blocks);
		expect(usage()).toBe(0);
		expect(work.stores.gc.nextDeadline(100)).toBeNull();
	}));
