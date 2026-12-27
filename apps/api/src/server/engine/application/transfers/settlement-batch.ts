import type { ScheduleTimer } from "../ports/runtime";
import type { CoordinatorUnitOfWork } from "../ports/unit-of-work";
import type { TransferStores } from "./session";
import type { settleWrite } from "./settlement";

const MAX_SETTLEMENTS = 16;

type Result = ReturnType<typeof settleWrite>;
type Settlement = (stores: TransferStores) => Result;
type Item = PromiseWithResolvers<Result> & { settle: Settlement };

// One queue per vault. Callers retain the generation lock, recovery pin and
// activity admission until the transaction has returned.
export function createSettlementBatch(unitOfWork: CoordinatorUnitOfWork<keyof TransferStores>, schedule: ScheduleTimer) {
	let pending: Item[] = [];
	let cancel: (() => void) | undefined;

	function flush() {
		const items = pending;
		pending = [];
		cancel = undefined;
		let current: Item | undefined;
		try {
			const results = unitOfWork.run(stores => items.map(item => {
				current = item;
				const result = item.settle(stores);
				current = undefined;
				return result;
			}));
			items.forEach((item, i) => item.resolve(results[i]));
		} catch (error) {
			// A thrown item rolled back the group. Isolate its peers without
			// repeating storage I/O. Never replay an uncertain transaction commit.
			for (const item of items) {
				if (!current || item === current) {
					item.reject(error);
					continue;
				}
				try {
					item.resolve(unitOfWork.run(item.settle));
				} catch (individualError) {
					item.reject(individualError);
				}
			}
		}
	}

	return (settle: Settlement) => {
		if (!pending.length) cancel = schedule(flush, 0);
		const item = { settle, ...Promise.withResolvers<Result>() };
		pending.push(item);
		if (pending.length === MAX_SETTLEMENTS) {
			cancel?.();
			flush();
		}
		return item.promise;
	};
}
