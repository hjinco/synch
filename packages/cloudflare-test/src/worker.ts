import "./unsafe.d.ts";
import unsafe from "workerd:unsafe";

type Action = (instance: Rpc.DurableObjectBranded, state: DurableObjectState) => Promise<void>;
const actions = new Map<string, Action>();

// Only the ID crosses RPC. The test and its subclass of the real Durable Object
// share an isolate, so callbacks can inspect native SQLite cursors and sockets.
export function dispatchInDurableObject(id: string, instance: Rpc.DurableObjectBranded, state: DurableObjectState) {
  const action = actions.get(id);
  if (!action) throw new Error("Unknown Durable Object test callback");
  return action(instance, state);
}

export async function runInDurableObject<T extends Rpc.DurableObjectBranded, R>(
  stub: DurableObjectStub<T>,
  callback: (instance: T, state: DurableObjectState) => R | Promise<R>,
): Promise<R> {
  const id = crypto.randomUUID();
  let result: { value: R } | { error: unknown } | undefined;
  actions.set(id, async (instance, state) => {
    try {
      result = { value: await callback(instance as T, state) };
    } catch (error) {
      result = { error };
    }
  });
  try {
    await (stub as DurableObjectStub<T> & { runTestCallback(id: string): Promise<void> }).runTestCallback(id);
    if (!result) throw new Error("Durable Object did not run the test callback");
    if ("error" in result) throw result.error;
    return result.value;
  } finally {
    actions.delete(id);
  }
}

export function evictDurableObject(stub: DurableObjectStub) {
  return unsafe.evict(stub, { webSockets: "hibernate" });
}

export function createScheduledController({ cron }: { cron: string }): ScheduledController {
  return { cron, scheduledTime: Date.now(), noRetry() {} };
}
