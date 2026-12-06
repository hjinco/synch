import { expect, it } from "vitest";
import { Schedule } from "./schedule";

it("only an explicit restart can accept new work after a stop", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  schedule.dispatch("connected");
  const first = schedule.status();
  schedule.dispatch("start");
  expect(schedule.status()).toEqual(first);
  schedule.dispatch("drain");
  schedule.dispatch("stop");
  for (const event of ["connected", "connect", "reconnect", "retry", "drain", "idle"] as const) {
    expect(schedule.dispatch(event)).toBeNull();
    expect(schedule.active()).toBe(false);
  }
  schedule.dispatch("start");
  expect(schedule.status()).toMatchObject({ generation: first.generation + 1, active: true, liveAndIdle: false });
  schedule.dispose();
});

it("only emits connection notifications when the connection changes", () => {
  const schedule = new Schedule();
  schedule.dispatch("start");
  expect(schedule.dispatch("reconnect")).toBe("reconnecting");
  expect(schedule.dispatch("reconnect")).toBeNull();
  expect(schedule.dispatch("connect")).toBe("connecting");
  expect(schedule.dispatch("connected")).toBe("live");
  expect(schedule.dispatch("drain")).toBeNull();
  expect(schedule.status().liveAndIdle).toBe(false);
  expect(schedule.dispatch("idle")).toBeNull();
  expect(schedule.status().liveAndIdle).toBe(true);
  schedule.dispose();
});
