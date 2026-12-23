import { afterEach, expect, it, vi } from "bun:test";
import { isContentTransfer, SharedBandwidth, transferItems } from "./bandwidth";

afterEach(() => vi.useRealTimers());

it("counts direct uploads and object bodies without charging transfer control requests", () => {
  const url = "https://example.test/v1/sync/transfers/id";
  const body = new ArrayBuffer(16);
  expect(isContentTransfer({ url, method: "PUT", body })).toBe(true);
  expect(isContentTransfer({ url, method: "PUT" })).toBe(false);
  expect(isContentTransfer({ url, method: "GET" })).toBe(false);
  expect(isContentTransfer({ url: url + "/members/root/0", method: "PUT", body: "{}" })).toBe(
    false,
  );
  for (const route of ["/objects/id", "/blobs/id"]) {
    expect(isContentTransfer({ url: url + route, method: "PUT", body })).toBe(true);
    expect(isContentTransfer({ url: url + route, method: "GET" })).toBe(true);
  }
});

it("shares one budget, allowing small bodies past a large attachment", async () => {
  vi.useFakeTimers();
  const link = new SharedBandwidth([{ afterMs: 0, bytesPerSecond: 1000 }], () => Date.now());
  let large = false;
  let small = false;
  void link.transfer(900).then(() => {
    large = true;
  });
  void link.transfer(100).then(() => {
    small = true;
  });
  await vi.advanceTimersByTimeAsync(190);
  expect(small).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  expect(small).toBe(true);
  expect(large).toBe(false);
  await vi.advanceTimersByTimeAsync(790);
  expect(large).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  expect(large).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("integrates a capacity change for already active transfers", async () => {
  vi.useFakeTimers();
  const link = new SharedBandwidth(
    [
      { afterMs: 0, bytesPerSecond: 1000 },
      { afterMs: 500, bytesPerSecond: 500 },
    ],
    () => Date.now(),
  );
  let done = false;
  void link.transfer(1000).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(1490);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  expect(done).toBe(true);
});

it("does not bank idle capacity or charge a new body for time before admission", async () => {
  vi.useFakeTimers();
  const link = new SharedBandwidth([{ afterMs: 0, bytesPerSecond: 1000 }], () => Date.now());
  await vi.advanceTimersByTimeAsync(10_000);
  let done = false;
  void link.transfer(100).then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(50);
  let second = false;
  void link.transfer(100).then(() => {
    second = true;
  });
  await vi.advanceTimersByTimeAsync(90);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(10);
  expect(done).toBe(true);
  expect(second).toBe(false);
  await vi.advanceTimersByTimeAsync(50);
  expect(second).toBe(true);
});

it("rejects invalid schedules", () => {
  for (const steps of [
    [],
    [{ afterMs: 0, bytesPerSecond: 0 }],
    [{ afterMs: 1, bytesPerSecond: 1 }],
    [
      { afterMs: 0, bytesPerSecond: 1 },
      { afterMs: 0, bytesPerSecond: 2 },
    ],
  ]) {
    expect(() => new SharedBandwidth(steps)).toThrow("Invalid bandwidth schedule");
  }
});

it("counts framed uploads and POST downloads as one transfer with multiple items", () => {
  const upload = {
    url: "https://example.test/v1/sync/transfers/batch",
    method: "PUT",
    body: new ArrayBuffer(6),
  };
  new DataView(upload.body).setUint16(4, 32);
  const download = {
    url: "https://example.test/v1/sync/roots/batch",
    method: "POST",
    body: JSON.stringify({ items: [{}, {}] }),
  };
  expect(isContentTransfer(upload)).toBe(true);
  expect(transferItems(upload)).toBe(32);
  expect(transferItems(download)).toBe(2);
  expect(isContentTransfer(download)).toBe(true);
  expect(
    isContentTransfer({ ...download, url: "https://example.test/v1/sync/transfers/id/seal" }),
  ).toBe(false);
  expect(transferItems({ url: "https://example.test/v1/sync/roots/id/objects/id" })).toBe(1);
});
