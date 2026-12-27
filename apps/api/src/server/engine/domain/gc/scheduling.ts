import { GC_CONTINUE_AFTER_MS, GC_POLICY_RECHECK_MS, GC_QUIET_MS, type GcPassResult } from "./policy";

export function idleGcAt(lastActiveAt: number) {
	return lastActiveAt + GC_QUIET_MS;
}

export function nextGcDeadline(input: {
	trigger: "idle" | "manual";
	result: GcPassResult;
	now: number;
	due: number | null;
	lastActiveAt: number;
}) {
	const { trigger, result, now, due, lastActiveAt } = input;
	if (due === null) return null;
	if (result === "disabled") return Math.max(due, now + GC_POLICY_RECHECK_MS);
	if (trigger === "manual") return due;
	return Math.max(due, now + GC_CONTINUE_AFTER_MS, idleGcAt(lastActiveAt));
}
