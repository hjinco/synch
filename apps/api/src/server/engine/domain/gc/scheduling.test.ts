import { expect, it } from "bun:test";
import { nextGcDeadline } from "./scheduling";

const idle = { trigger: "idle", result: "completed", now: 100_000, due: 100_000, lastActiveAt: 0 } as const;

it("yields between due pages and respects newer activity and future work", () => {
	expect(nextGcDeadline(idle)).toBe(101_000);
	expect(nextGcDeadline({ ...idle, result: "busy", lastActiveAt: 99_000 })).toBe(129_000);
	expect(nextGcDeadline({ ...idle, due: 150_000, lastActiveAt: 99_000 })).toBe(150_000);
	expect(nextGcDeadline({ ...idle, trigger: "manual", lastActiveAt: 99_000 })).toBe(100_000);
});

it.each(["idle", "manual"] as const)("rechecks disabled %s GC only while work remains", trigger => {
	const disabled = { ...idle, trigger, result: "disabled" } as const;
	expect(nextGcDeadline(disabled)).toBe(3_700_000);
	expect(nextGcDeadline({ ...disabled, due: 4_000_000 })).toBe(4_000_000);
	expect(nextGcDeadline({ ...disabled, due: null })).toBeNull();
});
