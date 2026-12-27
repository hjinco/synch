import { createHash } from "node:crypto";
import { testId } from "../uuid";
import type { EngineRuntime } from "../../../src/server/engine/application/ports/runtime";

export function createTestRuntime(start = 100) {
	let time = start;
	let id = 0;
	const pending = new Set<{ at: number; fire(): void }>();
	const runtime: EngineRuntime = {
		createSha256: () => createHash("sha256"),
		now: () => time,
		newId: () => testId(`test-id-${++id}`),
		scheduleTimer(fire, delay) {
			const timer = { at: time + delay, fire };
			pending.add(timer);
			// A next-turn flush must progress without advancing virtual time.
			if (delay === 0) queueMicrotask(() => {
				if (pending.delete(timer)) fire();
			});
			return () => { pending.delete(timer); };
		},
		reportError: () => {},
		logInfo: () => {},
	};
	function advanceTo(target: number) {
		if (target < time) throw new Error("test time cannot go backwards");
		for (;;) {
			const next = [...pending].sort((a, b) => a.at - b.at)[0];
			if (!next || next.at > target) break;
			time = next.at;
			pending.delete(next);
			next.fire();
		}
		time = target;
	}
	return { ...runtime, advanceTo };
}
