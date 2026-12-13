import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { RuleTester } from "oxlint/plugins-dev";
import plugin from "./test-design.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
const tester = new RuleTester({ languageOptions: { parserOptions: { lang: "ts" } } });
function check(name, tests) {
  tester.run(name, plugin.rules[name], tests);
}

check("no-spy-receiver-call", {
  valid: [
    "expect(spy.mock.contexts[0]).toBe(app);",
    "const receiver = spy.mock.contexts[0]; expect(receiver).toBe(app);",
    "expect(message.ack).toHaveBeenCalledOnce();",
    "const receiver = fixture.contexts[0]; receiver.stop();",
    "const receiver = spy.mock.contexts[0]; function stop(receiver) { receiver.stop(); }",
    "let receiver = spy.mock.contexts[0]; receiver = fixture; receiver.stop();",
  ],
  invalid: [
    "spy.mock.contexts[0].stop();",
    "const receiver = spy.mock.contexts[0]; receiver.stop();",
    "function stop() { receiver.stop(); } const receiver = spy.mock.contexts[0]; stop();",
    "const receiver = spy['mock']['contexts'].at(-1); receiver?.stop();",
    "(spy.mock.contexts[index] as Controller).stop();",
  ].map(code => ({ code, errors: [{ messageId: "receiverCall" }] })),
});

check("no-direct-stub-assertion", {
  valid: [
    "const load = vi.fn().mockResolvedValue(note); expect(await service.open()).toEqual(note);",
    "const load = vi.fn().mockResolvedValue(note); configure(load); expect(await load()).toEqual(note);",
    "const load = vi.fn().mockReturnValue(1); expect(load()).not.toBe(2);",
    "const load = vi.fn().mockResolvedValue(1); expect(load()).toBe(1);",
    "const load = vi.fn().mockReturnValue(promise); expect(await load()).toBe(promise);",
    "const load = vi.fn().mockReturnValue(1); expect(load()).toBe(2);",
    "const load = vi.fn().mockReturnValue(note); expect(load(note = other)).toBe(note);",
    "function check(vi) { const load = vi.fn().mockReturnValue(x); expect(load()).toBe(x); }",
  ],
  invalid: [
    "const load = vi.fn().mockResolvedValue(note); expect(await load()).toEqual(note);",
    "const load = vi.fn().mockResolvedValueOnce(note); await expect(load()).resolves.toBe(note);",
    "const load = vi.fn(); load.mockResolvedValue(note); expect(await load()).toEqual(note);",
    "import { vi as v, expect as check } from 'vitest'; const f = v.fn().mockReturnValueOnce(2); check(f()).toStrictEqual(2);",
  ].map(code => ({ code, errors: [{ messageId: "direct" }] })),
});

const scenario = fileURLToPath(new URL("../../tests/sync-e2e/scenarios/sync.test.ts", import.meta.url));
check("no-internal-imports-in-e2e", {
  valid: [
    "import { Device } from '../harness/device';",
    "import '@synch/sync-runtime/testing/integration';",
    "import '@synch/sync-runtime/store';",
    "import 'third-party/src/file';",
    "function f(require) { return require('@synch/sync-runtime/src/rules'); }",
    "import('./local/src/fixture');",
  ].map(code => ({ code, filename: scenario })),
  invalid: [
    "import type { X } from '../../../packages/sync-runtime/src/engine';",
    "export { f } from '@synch/sync-runtime/src/engine';",
    "export * from '../../../apps/api/src/server';",
    "import(`../../../packages/sync-client/src/auth`);",
    "require('@synch/sync-client/src/auth');",
    "type Session = import('@synch/sync-client/src/auth').Session;",
    "import auth = require('@synch/sync-client/src/auth');",
  ].map(code => ({ code, filename: scenario, errors: [{ messageId: "internal" }] })),
});

const acceptance = fileURLToPath(new URL("../../apps/obsidian-plugin/src/main.test.ts", import.meta.url));
check("no-prototype-spy-in-acceptance-tests", {
  valid: [
    "import { Adapter } from 'third-party'; vi.spyOn(Adapter.prototype, 'open');",
    "import { Fake } from './test-stubs/obsidian'; vi.spyOn(Fake.prototype, 'open');",
    "import { MockWebSocket } from '@synch/sync-runtime/testing/integration'; vi.spyOn(MockWebSocket.prototype, 'send');",
    "vi.spyOn(Date.prototype, 'getTime');",
    "import { Adapter } from './adapter'; vi.spyOn(new Adapter(), 'read');",
    "import { Adapter } from './adapter'; function test(vi) { vi.spyOn(Adapter.prototype, 'open'); }",
    "import { Adapter } from './adapter'; function test(Adapter) { vi.spyOn(Adapter.prototype, 'open'); }",
  ].map(code => ({ code, filename: acceptance })),
  invalid: [
    "import { SyncRuntime as R } from '@synch/sync-runtime'; vi.spyOn(R.prototype, 'startAutoSync');",
    "import * as api from './app/sync-controller'; vi.spyOn(api.SyncController.prototype, 'getSyncState');",
    "import Adapter from './adapter'; import { vi as mock } from 'vitest'; const proto = Adapter.prototype; mock.spyOn(proto, 'connect');",
  ].map(code => ({ code, filename: acceptance, errors: [{ messageId: "prototype" }] })),
});

check("no-sleep-before-assertion", {
  valid: [
    "await vi.advanceTimersByTimeAsync(100); expect(retry).toHaveBeenCalledOnce();",
    "await sleep(RETRY_COOLDOWN_MS); expect(remaining()).toBe(0);",
    "await new Promise(resolve => setTimeout(resolve, 0)); expect(sent).toBe(false);",
    "await new Promise(resolve => setTimeout(() => resolve(result), 100)); expect(sent).toBe(true);",
    "await request(100); expect(sent).toBe(true);",
    "await sleep(100); finish(); expect(sent).toBe(true);",
    "await sleep(100); function expect(x) {} expect(sent);",
    "await vi.waitFor(() => expect(done).toBe(true));",
  ],
  invalid: [
    "await sleep(100); expect(sent).toBe(true);",
    "await delay(100); await expect(result).resolves.toBe(true);",
    "import { setTimeout as wait } from 'node:timers/promises'; await wait(20); expect.soft(sent).toBe(true);",
    "await new Promise<void>(resolve => window.setTimeout(resolve, 50)); assert.equal(sent, true);",
    "await new Promise(function (done) { setTimeout(done, 200); }); expect(sent).toBe(true);",
    "await new Promise(done => setTimeout(() => done(), 100)); expect(sent).toBe(true);",
  ].map(code => ({ code, errors: [{ messageId: "sleep" }] })),
});

check("no-focused-fixture-test", {
  valid: [
    "import { it } from './helpers'; it.each(rows)('works', run);",
    "import { it } from './helpers'; function f(it) { it.only(); }",
    "import { it } from 'vitest'; it.only('handled by the built-in rule', run);",
    "import { testClient } from './helpers'; testClient.only();",
    "import * as fixtures from './helpers'; fixtures.store.only();",
  ],
  invalid: [
    "import { it } from '../support/memory/store-test'; it.only('focused', run);",
    "import { it as scenario } from './helpers'; scenario.concurrent['only'].each(rows)('focused', run);",
    "import * as fixtures from './helpers'; fixtures.it.only('focused', run);",
    "import { test } from './helpers'; test.skipIf(false).only('focused', run);",
  ].map(code => ({ code, errors: [{ messageId: "focused" }] })),
});

check("no-call-through-mock-history", {
  valid: [
    "expect(send).toHaveBeenCalledWith(message);",
    "expect(send.mock.calls[0][0]).toBe(handler);",
    "expect(send.mock.calls.map(([event]) => event)).toEqual(events);",
    "send.mock.calls.at(-1)?.at(0);",
    "const queued = add.mock.calls[0][0]; queued.then(onSettled);",
    "const handler = send.mock.calls[0][0]; function run(handler) { handler(); }",
    "let handler = send.mock.calls[0][0]; handler = fixture; handler();",
    "const [...calls] = send.mock.calls; calls.map(inspect);",
    "const { map } = send.mock.calls; map(inspect);",
    "const history = db.calls; history[0][0]();",
  ],
  invalid: [
    "send.mock.calls[0]![0].onError(err);",
    "send.mock.calls[0][1]?.(event);",
    "const options = send.mock.calls[0][0]; options.onReady();",
    "const cb = send.mock.calls.at(-1)!.at(0); cb();",
    "const [cb] = send.mock.calls.at(0); cb();",
    "const [{ onReady: ready }] = send.mock.calls[0]; ready();",
    "const { onReady } = send.mock.calls[0][0]; onReady();",
    "const tuple = send['mock']['calls'][index]; tuple[0]();",
  ].map(code => ({ code, errors: [{ messageId: "historyCall" }] })),
});

const castImports = "import { Controller } from './controller'; import { it as spec } from 'vitest';";
function controllerTest(body) {
  return { code: castImports + "spec('updates', async () => {" + body + "});", filename: acceptance };
}
check("no-object-cast-for-test-access", {
  valid: [
    controllerTest("const c = new Controller(); c.update();"),
    controllerTest("const c = new Controller(); const sdk = c as unknown as SDK; register(sdk);"),
    controllerTest("const c = new Controller(); const view = c as unknown as { deps: Deps }; register(view);"),
    controllerTest("const c = { run() {} }; const { deps } = c as unknown as { deps: Deps };"),
    { filename: acceptance, code: "import { SDK } from 'sdk'; it('x', () => { const c = new SDK(); (c as unknown as { deps: D }).deps; });" },
    { filename: acceptance, code: castImports + "function helper() { const c = new Controller(); (c as unknown as { deps: D }).deps; }" },
  ],
  invalid: [
    controllerTest("const c = new Controller(); const { deps } = c as unknown as { deps: Deps };"),
    controllerTest("const c = new Controller(); (c as unknown as { deps: Deps }).deps.run();"),
    controllerTest("const c = new Controller(); const view = c as unknown as { deps: Deps }; view.deps.run();"),
    { filename: acceptance, options: [{ testFactories: ["startPluginController"] }], code:
      "import { startPluginController as start } from './__tests__/factory'; it.each(rows)('x', async () => { const c = await start(); const { deps } = c as unknown as { deps: D }; });" },
  ].map(test => ({ ...test, errors: [{ messageId: "castAccess" }] })),
});
