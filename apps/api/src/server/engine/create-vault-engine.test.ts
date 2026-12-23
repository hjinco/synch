import { envelope } from "../../../test/helpers/metadata-envelope";
import { uploadPlan } from "../../../test/helpers/upload-sessions";
import { sealUpload } from "../../../test/helpers/v3-commit";
import { testId } from "../../../test/helpers/uuid";
import { createTestRuntime } from "../../../test/helpers/engine-runtime";
import { afterEach, expect, it, vi } from "vitest";
import {
  createMockCoordinatorSocketService,
  socketServiceMock,
  testSocketSession,
} from "../../../test/helpers/coordinator";
import { closeAllTestSqliteCoordinators } from "../../../test/helpers/sqlite-coordinator";
import { author, createTestEngine } from "../../../test/helpers/vault-engine";
import { CoordinatorControlMessageHandler, createCoordinatorApi } from "../modules/sync";
import { PersistentMaintenanceScheduler } from "./adapters/sqlite/persistent-maintenance-scheduler";

afterEach(() => {
  vi.restoreAllMocks();
  closeAllTestSqliteCoordinators();
});

it("rejects a commit revoked during commit preflight and accepts the new access version", async () => {
  const { engine, holdNextPreflight, sqlite } = await createTestEngine({
    readAccess: async () => ({
      suspended: false,
      grants: [{ userId: author.userId, accessVersion: 2 }],
    }),
  });
  const created = await sealUpload(engine.uploads, author, {
    ...uploadPlan("add"),
    entryId: testId("note"),
  });
  const input = { mutations: [created] };
  const preflight = holdNextPreflight();
  const pending = engine.entries.commitV3(author, input);
  await preflight.started;
  await engine.access.refreshSharing(author.vaultId);
  preflight.release();
  await expect(pending).rejects.toMatchObject({ code: "vault_access_denied" });
  expect(sqlite.cursorStore.currentCursor()).toBe(0);
  await expect(
    engine.entries.commitV3({ ...author, accessVersion: 2 }, input),
  ).resolves.toMatchObject({ cursor: 1 });
});

it("closes idle sockets at their own deadlines and checks expiry even before the alarm runs", async () => {
  const clock = createTestRuntime(1_000);
  const sessions = [2_000, 3_000].map((authExpiresAt) => ({
    connectionId: String(authExpiresAt),
    session: testSocketSession({ authExpiresAt }),
  }));
  const socket = socketServiceMock();
  socket.listSocketSessions = () =>
    sessions.map((record) => ({
      ...record,
      close: (code, reason) => socket.closeSocket(record.connectionId, code, reason),
    }));
  const { engine, alarm } = await createTestEngine({ runtime: clock, socketGateway: socket });
  for (const { session } of sessions) await engine.connections.opened(session);
  expect(alarm.getAlarm()).toBe(2_000);
  clock.advanceTo(2_000);
  expect(() => engine.connections.requireAccess(sessions[0].session)).toThrow("invalid_token");
  expect(() => engine.connections.requireAccess(sessions[1].session)).not.toThrow();
  await engine.maintenance.run();
  expect(socket.closeSocket).toHaveBeenCalledExactlyOnceWith(
    "2000",
    1012,
    "refresh sync credentials",
  );
  sessions.shift();
  expect(alarm.getAlarm()).toBe(3_000);
  clock.advanceTo(3_000);
  await engine.maintenance.run();
  expect(socket.closeSocket).toHaveBeenLastCalledWith("3000", 1012, "refresh sync credentials");
});

it.each(["renewed", "expired", "disconnected", "replaced", "revoked"] as const)(
  "rechecks the original connection after preflight when it was %s",
  async (outcome) => {
    const clock = createTestRuntime(1_000);
    let current = testSocketSession({ ...author, authExpiresAt: 4_000 });
    const sockets = createMockCoordinatorSocketService({
      // Like a restored socket attachment, each read returns a separate snapshot.
      readSocketSession: (id) => (id === "sender" ? { ...current } : null),
      attachSocketSession: (_, session) => {
        current = session;
      },
    });
    const { engine, holdNextPreflight, sqlite } = await createTestEngine({
      runtime: clock,
      socketGateway: sockets,
      readAccess: async () => ({
        suspended: false,
        grants: [{ userId: author.userId, accessVersion: 2 }],
      }),
    });
    const handler = new CoordinatorControlMessageHandler(sockets, createCoordinatorApi(engine));
    const created = await sealUpload(engine.uploads, author, {
      ...uploadPlan("write"),
      entryId: testId("note"),
    });
    const preflight = holdNextPreflight();
    const pending = handler.handle("sender", {
      type: "commit_mutations",
      requestId: "write",
      mutations: [created],
    });
    await preflight.started;
    if (outcome !== "expired") {
      await handler.handle("sender", {
        type: "reauthenticate",
        requestId: "renew",
        token: "fresh",
      });
      expect(current.authExpiresAt).toBeGreaterThan(4_000);
    }
    if (outcome === "disconnected") sockets.readSocketSession = () => null;
    if (outcome === "replaced") current = { ...current, sid: "different-login" };
    if (outcome === "revoked") await engine.access.refreshSharing(author.vaultId);
    clock.advanceTo(4_001);
    preflight.release();
    await pending;
    expect(sqlite.cursorStore.currentCursor()).toBe(outcome === "renewed" ? 1 : 0);
    expect(sockets.sendSocketMessage).toHaveBeenLastCalledWith(
      "sender",
      expect.objectContaining({
        requestId: "write",
        type: outcome === "renewed" ? "commit_mutations_committed" : "commit_mutations_failed",
      }),
    );
  },
);

it("rechecks the vault pause before accepting a prepared socket", async () => {
  const { engine } = await createTestEngine();
  const prepared = await engine.connections.prepare("token", author.vaultId);
  engine.vault.setSyncPause(author.vaultId, "maintenance");
  expect(() => engine.connections.assertSessionAccess(prepared)).toThrow(
    expect.objectContaining({ status: 503, code: "sync_paused" }),
  );

  engine.vault.setSyncPause(author.vaultId, null);
  const reconnected = await engine.connections.prepare("token", author.vaultId);
  expect(() => engine.connections.assertSessionAccess(reconnected)).not.toThrow();
});

it.each(["transient", "replay", "restart"] as const)(
  "acknowledges and broadcasts once while recovering a lost alarm via %s",
  async (recovery) => {
    const clock = createTestRuntime();
    const socket = socketServiceMock();
    const { engine, sqlite, alarm, statusWriter } = await createTestEngine({
      runtime: clock,
      socketGateway: socket,
    });
    const handler = new CoordinatorControlMessageHandler(socket, createCoordinatorApi(engine));
    const fail = () => {
      throw new Error("alarm unavailable");
    };
    if (recovery === "transient") alarm.setAlarm.mockImplementationOnce(fail);
    else alarm.setAlarm.mockImplementation(fail);

    const created = await sealUpload(engine.uploads, testSocketSession(), {
      ...uploadPlan("m1"),
      entryId: testId("entry"),
    });
    const message = {
      type: "commit_mutations" as const,
      requestId: "write",
      mutations: [created],
    };
    await handler.handle("sender", message);
    const ack = {
      type: "commit_mutations_committed",
      cursor: 1,
      results: [expect.objectContaining({ status: "accepted", cursor: 1, revision: 1 })],
    };
    expect(socket.sendSocketMessage).toHaveBeenLastCalledWith(
      "sender",
      expect.objectContaining(ack),
    );
    expect(socket.broadcastExcept).toHaveBeenCalledWith("sender", {
      type: "cursor_advanced",
      cursor: 1,
    });
    expect(alarm.getAlarm() !== null).toBe(recovery === "transient");
    alarm.setAlarm.mockReset();
    if (recovery === "restart") {
      const scheduler = new PersistentMaintenanceScheduler(sqlite.handle, alarm, "[restart]");
      await scheduler.ensureArmed();
      expect(alarm.getAlarm()).not.toBeNull();
    }
    await handler.handle("sender", { ...message, requestId: "retry" });
    expect(socket.sendSocketMessage).toHaveBeenLastCalledWith(
      "sender",
      expect.objectContaining({
        ...ack,
        requestId: "retry",
      }),
    );
    expect(socket.broadcastExcept).toHaveBeenCalledTimes(1);

    const due = alarm.getAlarm();
    if (due === null) throw new Error("health job has no alarm");
    clock.advanceTo(due);
    await engine.maintenance.run();
    expect(statusWriter.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ currentCursor: 1, entryCount: 1 }),
      due,
    );
  },
);

it("publishes a first commit made while the previous health summary was in flight", async () => {
  const clock = createTestRuntime();
  const { engine, alarm, scheduler, statusWriter } = await createTestEngine({ runtime: clock });
  await scheduler.defer("health_summary_flush", clock.now(), clock.now());
  statusWriter.upsert.mockImplementationOnce(async () => {
    const created = await sealUpload(engine.uploads, author, {
      ...uploadPlan("create"),
      entryId: testId("note"),
    });
    await engine.entries.commitV3(author, { mutations: [created] });
  });
  await engine.maintenance.run();
  expect(statusWriter.upsert.mock.calls[0][0]).toMatchObject({
    currentCursor: 0,
    storageUsedBytes: 0,
  });
  clock.advanceTo(alarm.getAlarm()!);
  await engine.maintenance.run();
  expect(statusWriter.upsert).toHaveBeenLastCalledWith(
    expect.objectContaining({ currentCursor: 1, entryCount: 1, storageUsedBytes: 64 }),
    clock.now(),
  );
});

it("rolls entries and GC back together when the health job cannot be saved, then drains both jobs on retry", async () => {
  const clock = createTestRuntime();
  const { engine, sqlite, alarm, statusWriter } = await createTestEngine({ runtime: clock });
  const scheduler = new PersistentMaintenanceScheduler(sqlite.handle, alarm, "[test]");
  const created = await sealUpload(engine.uploads, author, {
    ...uploadPlan("m0"),
    entryId: testId("entry"),
  });
  await expect(engine.entries.commitV3(author, { mutations: [created] })).resolves.toMatchObject({
    cursor: 1,
    broadcastCursor: 1,
  });
  sqlite.handle.exec("DELETE FROM maintenance_jobs");
  alarm.deleteAlarm();
  sqlite.handle.exec(`CREATE TRIGGER fail_job BEFORE INSERT ON maintenance_jobs
		WHEN NEW.key = 'health_summary_flush' BEGIN SELECT RAISE(ABORT, 'job unavailable'); END`);
  const input = {
    mutations: [
      {
        entryId: testId("entry"),
        mutationId: testId("m1"),
        baseRevision: 1,
        op: "upsert" as const,
        contentRef: created.contentRef,
        encryptedMetadata: envelope("encrypted-1"),
      },
    ],
  };
  await expect(engine.entries.commitV3(author, input)).rejects.toThrow("job unavailable");
  expect(
    await engine.entries.listStates(author, {
      sinceCursor: 0,
      targetCursor: null,
      after: null,
      limit: 1,
    }),
  ).toMatchObject({
    targetCursor: 1,
    entries: [expect.objectContaining({ revision: 1 })],
  });
  await scheduler.ensureArmed();
  expect(alarm.getAlarm()).toBeNull();

  sqlite.handle.exec("DROP TRIGGER fail_job");
  await expect(engine.entries.commitV3(author, input)).resolves.toMatchObject({
    cursor: 2,
    broadcastCursor: 2,
  });
  const healthAt = alarm.getAlarm();
  if (healthAt === null) throw new Error("missing health alarm");
  clock.advanceTo(healthAt);
  await engine.maintenance.run();
  expect(statusWriter.upsert).toHaveBeenCalledWith(
    expect.objectContaining({ currentCursor: 2 }),
    healthAt,
  );
  const gcAt = alarm.getAlarm();
  if (gcAt === null) throw new Error("missing history expiry alarm");
  expect(gcAt).toBeGreaterThan(healthAt);
  clock.advanceTo(gcAt);
  await engine.maintenance.run();
  expect(statusWriter.upsert).toHaveBeenCalledWith(
    expect.objectContaining({ lastGcAt: gcAt }),
    gcAt,
  );
});
