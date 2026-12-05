import { expect, it } from "vitest";
import { transition, type LoopState } from "./transitions";

it("only an explicit restart can accept new work after a stop", () => {
  const live: LoopState = { connection: "live", execution: "idle", generation: 4 };
  const stopped = transition(transition(live, "drain").state, "stop").state;
  for (const event of ["connected", "connect", "reconnect", "retry", "drain", "idle"] as const) {
    expect(transition(stopped, event)).toEqual({ state: stopped });
  }
  expect(transition(stopped, "start").state).toEqual({ connection: "starting", execution: "idle", generation: 5 });
  expect(transition(live, "start").state).toEqual(live);
});

it("only emits connection notifications when the connection changes", () => {
  const live: LoopState = { connection: "live", execution: "idle", generation: 1 };
  const reconnect = transition(live, "reconnect");
  expect(reconnect.notify).toBe("reconnecting");
  expect(transition(reconnect.state, "reconnect").notify).toBeUndefined();
  const connecting = transition(reconnect.state, "connect");
  expect(connecting.notify).toBe("connecting");
  expect(transition(connecting.state, "connected").notify).toBe("live");
  expect(transition(transition(live, "drain").state, "idle").notify).toBeUndefined();
});
