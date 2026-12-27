import { install, type Clock } from "@sinonjs/fake-timers";
import { expect as match } from "expect";
import { fn, spyOn } from "jest-mock";
import { format } from "node:util";

// bun:test is native to Bun. Only this module is substituted in the workerd bundle.
function withMessage<T extends object>(matchers: T, message: string): T {
  function fail(error: unknown): never {
    if (error instanceof Error) error.stack = message + "\n" + (error.stack ?? error.message);
    throw error;
  }
  return new Proxy(matchers, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (value && typeof value === "object") return withMessage(value, message);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        try {
          const result = value(...args);
          return result instanceof Promise ? result.catch(fail) : result;
        } catch (error) {
          fail(error);
        }
      };
    },
  });
}

export const expect = Object.assign((received: unknown, message?: string) => {
  const matchers = match(received);
  return message ? withMessage(matchers, message) : matchers;
}, match);

type Hook = () => unknown;
type Scope = { name: string; before: Hook[]; after: Hook[] };
type Case = { name: string; timeout?: number; scopes: Scope[]; run: Hook };

const root: Scope = { name: "", before: [], after: [] };
const scopes = [root];
const cases: Case[] = [];
let finished: Hook[] | undefined;

function each(register: (name: string, run: Hook, timeout?: number) => void) {
  return (rows: unknown[]) => (title: string, run: (...args: unknown[]) => unknown, timeout?: number) => {
    for (const row of rows) {
      const args = Array.isArray(row) ? row : [row];
      let i = 0;
      const name = title.replace(/%[sij]|\$(\w+)/g, (placeholder, key) =>
        key ? String(Reflect.get(row as object, key)) : format(placeholder, args[i++]));
      register(name, () => run(...args), timeout);
    }
  };
}

export function describe(name: string, register: Hook) {
  scopes.push({ name, before: [], after: [] });
  try {
    register();
  } finally {
    scopes.pop();
  }
}
describe.each = each(describe);

type Options = number | { timeout?: number };

export function it(name: string, first: Hook | Options, second?: Hook | Options) {
  const run = typeof first === "function" ? first : second;
  const options = typeof first === "function" ? second : first;
  if (typeof run !== "function" || typeof options === "function") throw new TypeError(`Invalid test: ${name}`);
  const timeout = typeof options === "number" ? options : options?.timeout;
  cases.push({ name: [...scopes.slice(1).map(s => s.name), name].join(" > "), timeout, scopes: [...scopes], run });
}
it.each = each(it);
export { it as test };
export const beforeEach = (hook: Hook) => scopes.at(-1)!.before.push(hook);
export const afterEach = (hook: Hook) => scopes.at(-1)!.after.push(hook);
export function onTestFinished(hook: Hook) {
  if (!finished) throw new Error("onTestFinished requires a running test");
  finished.push(hook);
}

export function list() {
  return cases.map(({ name, timeout }) => ({ name, timeout }));
}

export async function run(index: number) {
  const current = cases[index];
  if (!current) throw new Error(`No test at index ${index}`);
  if (finished) throw new Error("Tests in a workerd isolate must run serially");
  const errors: unknown[] = [];
  const onRejection = (event: PromiseRejectionEvent) => errors.push(event.reason);
  addEventListener("unhandledrejection", onRejection);
  finished = [];
  try {
    for (const scope of current.scopes) for (const hook of scope.before) await hook();
    await current.run();
  } catch (error) {
    errors.push(error);
  } finally {
    const after = current.scopes.toReversed().flatMap(scope => scope.after);
    for (const hook of [...after, ...finished.reverse(), () => vi.useRealTimers()]) {
      try {
        await hook();
      } catch (error) {
        errors.push(error);
      }
    }
    finished = undefined;
    // Let workerd deliver any unhandled rejections from the test or cleanup.
    await new Promise(resolve => setTimeout(resolve, 0));
    removeEventListener("unhandledrejection", onRejection);
  }
  for (const { error } of match.extractExpectedAssertionsErrors()) errors.push(error);
  if (errors.length) throw new AggregateError(errors);
}

let clock: Clock | undefined;
export const vi = {
  fn, spyOn,
  useFakeTimers() {
    clock = install({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  },
  async advanceTimersByTimeAsync(ms: number) {
    if (!clock) throw new Error("Call useFakeTimers() first");
    await clock.tickAsync(ms);
  },
  useRealTimers() {
    clock?.uninstall();
    clock = undefined;
  },
  async waitFor(check: Hook, { timeout = 1000, interval = 50 } = {}) {
    const start = Date.now();
    for (;;) {
      try {
        return await check();
      } catch (error) {
        if (Date.now() - start >= timeout) throw error;
        await new Promise(resolve => setTimeout(resolve, interval));
      }
    }
  },
};
