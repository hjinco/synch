import type { Plugin } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";

import { SynchOpenFilePresence, type SynchPresenceHost } from "./open-file-presence";
import { colorForPresenceId, labelTextColorForPresenceId } from "./presence-codec";
import type { PresenceWorkspace } from "./open-paths";
import type { PresenceUpdatedPush } from "./presence-relay";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe("open file presence", () => {
  it("does not republish presence for sync progress or while idle", async () => {
    const { host, presence } = startPresence({
      focused: true,
      host: { getPresenceEntryIds: async () => ["entry-a"] },
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 4; i++) {
      await presence.syncSession();
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(host.updatePresence).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(host.updatePresence).toHaveBeenCalledTimes(1);
    expect(host.clearPresence).not.toHaveBeenCalled();
  });

  it("refreshes watches when sync assigns an entry ID to an open file", async () => {
    let entryId: string | null = null;
    const { host, presence } = startPresence({
      focused: true,
      host: { getPresenceEntryIds: async () => [entryId] },
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith([]);

    entryId = "entry-a";
    await presence.syncSession();
    await flushPromises();
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["entry-a"]);
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledExactlyOnceWith("entry-a", {
      anchor: { line: 0, ch: 0 },
      head: { line: 0, ch: 0 },
    });
  });

  it("uses an immediate availability update in place of a pending cursor timer", async () => {
    const { presence, host } = startPresence({
      focused: true,
      host: { getPresenceEntryIds: async () => ["a"] },
    });
    await flushPromises();
    presence.onAvailabilityChanged(true);
    await flushPromises();
    expect(host.updatePresence).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledOnce();
  });

  it("publishes again when peer availability returns", async () => {
    const { host, presence } = startPresence();
    await vi.advanceTimersByTimeAsync(400);
    expect(host.clearPresence).toHaveBeenCalledTimes(1);

    presence.onReset();
    presence.onAvailabilityChanged(true);
    await flushPromises();
    expect(host.clearPresence).toHaveBeenCalledTimes(2);
  });

  it("coalesces notifications and applies only the latest paths after an in-flight lookup", async () => {
    const first = Promise.withResolvers<string[]>();
    const getPresenceEntryIds = vi
      .fn(async (paths: readonly string[]) => [...paths])
      .mockReturnValueOnce(first.promise);
    const { workspace, presence, host } = startPresence({
      paths: ["A.md", "Other.md"],
      host: { getPresenceEntryIds },
    });
    await flushPromises();
    workspace.setPath("B.md");
    workspace.trigger("file-open");
    const progress = Array.from({ length: 20 }, () => presence.syncSession());
    workspace.setPath("C.md");
    workspace.trigger("active-leaf-change");
    expect(getPresenceEntryIds).toHaveBeenCalledExactlyOnceWith(["A.md", "Other.md"]);
    first.resolve(["stale"]);
    await Promise.all(progress);
    expect(getPresenceEntryIds).toHaveBeenCalledTimes(2);
    expect(getPresenceEntryIds).toHaveBeenLastCalledWith(["C.md", "Other.md"]);
    expect(host.setPresenceWatch).toHaveBeenCalledExactlyOnceWith(["C.md", "Other.md"]);

    await Promise.all(Array.from({ length: 20 }, () => presence.syncSession()));
    expect(getPresenceEntryIds).toHaveBeenCalledTimes(3);
  });

  it("starts a new watch immediately after reconnect and ignores the superseded lookup", async () => {
    const first = Promise.withResolvers<string[]>();
    let connected = true;
    const { presence, host } = startPresence({
      host: {
        hasConnectedRemoteVault: () => connected,
        getPresenceEntryIds: vi.fn(async () => ["new"]).mockReturnValueOnce(first.promise),
      },
    });
    await flushPromises();
    connected = false;
    await presence.syncSession();
    expect(host.setPresenceWatch).toHaveBeenCalledExactlyOnceWith(null);
    connected = true;
    await presence.syncSession();
    await flushPromises();
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["new"]);
    first.resolve(["stale"]);
    await flushPromises();
    expect(host.setPresenceWatch).toHaveBeenCalledTimes(2);
  });

  it("clears the cursor when the active entry moves to another pane without changing the watched set", async () => {
    let moved = false;
    const { presence, host } = startPresence({
      paths: ["A.md", "B.md"],
      focused: true,
      host: {
        getPresenceEntryIds: async (paths) =>
          paths.map((path) => (path === (moved ? "B.md" : "A.md") ? "file" : null)),
      },
    });
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledExactlyOnceWith("file", expect.anything());
    moved = true;
    await presence.syncSession();
    await vi.advanceTimersByTimeAsync(400);
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["file"]);
    expect(host.clearPresence).toHaveBeenCalledOnce();
    expect(host.updatePresence).toHaveBeenCalledOnce();
  });

  it("discards an older cursor lookup when sync replaces the active entry", async () => {
    const cursor = Promise.withResolvers<string[]>();
    const getPresenceEntryIds = vi
      .fn(async () => ["new"])
      .mockResolvedValueOnce(["old"])
      .mockReturnValueOnce(cursor.promise);
    const { presence, host } = startPresence({ focused: true, host: { getPresenceEntryIds } });
    await flushPromises();
    presence.onAvailabilityChanged(true);
    await presence.syncSession();
    cursor.resolve(["old"]);
    await flushPromises();
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["new"]);
    expect(host.updatePresence).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledExactlyOnceWith("new", expect.anything());
  });

  it("refreshes an older pane lookup if a cursor lookup learns the new ID first", async () => {
    const panes = Promise.withResolvers<string[]>();
    const getPresenceEntryIds = vi
      .fn(async () => ["new"])
      .mockResolvedValueOnce(["old"])
      .mockResolvedValueOnce(["old"])
      .mockReturnValueOnce(panes.promise);
    const { presence, host } = startPresence({ focused: true, host: { getPresenceEntryIds } });
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledExactlyOnceWith("old", expect.anything());
    const progress = presence.syncSession();
    await flushPromises();
    presence.onAvailabilityChanged(true);
    await flushPromises();
    expect(host.updatePresence).toHaveBeenLastCalledWith("new", expect.anything());
    panes.resolve(["old"]);
    await progress;
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["new"]);
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledTimes(2);
  });

  it("discards an older pane lookup if the active file acquires an ID already watched in another pane", async () => {
    const panes = Promise.withResolvers<Array<string | null>>();
    let moved = false;
    const getPresenceEntryIds = vi.fn<SynchPresenceHost["getPresenceEntryIds"]>(async (paths) =>
      paths.map((path) => (path === (moved ? "A.md" : "B.md") ? "file" : null)),
    );
    const { presence, host } = startPresence({
      paths: ["A.md", "B.md"],
      focused: true,
      host: { getPresenceEntryIds },
    });
    await vi.advanceTimersByTimeAsync(400);
    getPresenceEntryIds.mockReturnValueOnce(panes.promise);
    const progress = presence.syncSession();
    await flushPromises();
    moved = true;
    presence.onAvailabilityChanged(true);
    await flushPromises();
    panes.resolve([null, "file"]);
    await progress;
    await vi.advanceTimersByTimeAsync(400);
    expect(host.updatePresence).toHaveBeenCalledExactlyOnceWith("file", expect.anything());
  });

  it("keeps an empty watch without looking up paths when no notes are open", async () => {
    const { host } = startPresence({ paths: [] });
    await flushPromises();
    expect(host.getPresenceEntryIds).not.toHaveBeenCalled();
    expect(host.setPresenceWatch).toHaveBeenCalledExactlyOnceWith([]);
  });

  it("watches every open markdown entry", async () => {
    const { host } = startPresence({
      paths: ["Active.md", "Other.md"],
      host: {
        getPresenceEntryIds: async (paths) =>
          paths.map((path) => (path === "Active.md" ? "entry-active" : "entry-other")),
      },
    });
    await flushPromises();

    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["entry-active", "entry-other"]);
  });

  it("limits watches after dropping missing, blank and duplicate IDs", async () => {
    const paths = Array.from({ length: 101 }, (_, i) => `note-${i}.md`);
    const { host } = startPresence({
      paths: ["missing.md", "blank.md", "alias.md", ...paths],
      host: {
        getPresenceEntryIds: async (paths) =>
          paths.map((path) => {
            if (path === "missing.md") return null;
            if (path === "blank.md") return " ";
            if (path === "alias.md") return " note-0.md ";
            return path;
          }),
      },
    });
    await flushPromises();
    expect(host.setPresenceWatch).toHaveBeenCalledExactlyOnceWith(paths.slice(0, 100));
  });

  it("clears remote decorations when the watched entry changes", async () => {
    const { workspace, host, presence } = startPresence({
      host: {
        getPresenceEntryIds: async (paths) =>
          paths.map((path) => (path === "A.md" ? "entry-a" : "entry-b")),
        getPresencePath: async () => "A.md",
      },
    });
    await flushPromises();

    presence.onUpdated(presenceUpdate("peer-1", "entry-a"));
    await flushPromises();
    expect(lastPresenceValues(workspace.dispatch).carets).toEqual([
      {
        presenceId: "peer-1",
        label: "Peer",
        color: colorForPresenceId("peer-1"),
        textColor: labelTextColorForPresenceId("peer-1"),
        line: 1,
        ch: 2,
      },
    ]);

    workspace.setPath("B.md");
    workspace.trigger("active-leaf-change");
    await flushPromises();

    expect(lastPresenceValues(workspace.dispatch)).toEqual({
      carets: [],
      selections: [],
    });
    expect(host.setPresenceWatch).toHaveBeenLastCalledWith(["entry-b"]);
  });

  it("ignores a missing peer path from an earlier session without cancelling its newer lookup", async () => {
    const stale = Promise.withResolvers<string | null>();
    const latest = Promise.withResolvers<string | null>();
    const { workspace, presence } = startPresence({
      host: {
        getPresenceEntryIds: async () => ["entry-a"],
        getPresencePath: vi.fn(() => latest.promise).mockReturnValueOnce(stale.promise),
      },
    });
    await flushPromises();
    presence.onUpdated(presenceUpdate("peer-1", "entry-a"));
    presence.onReset();
    presence.onUpdated(presenceUpdate("peer-1", "entry-a"));
    stale.resolve(null);
    await flushPromises();
    latest.resolve("A.md");
    await flushPromises();
    expect(lastPresenceValues(workspace.dispatch).carets).toHaveLength(1);
  });

  it("does not restore a peer after it is cleared during path lookup", async () => {
    const pendingPath = Promise.withResolvers<string | null>();
    const { workspace, presence } = startPresence({
      host: {
        getPresenceEntryIds: async () => ["entry-a"],
        getPresencePath: () => pendingPath.promise,
      },
    });
    await flushPromises();

    const dispatchCountBeforeUpdate = workspace.dispatch.mock.calls.length;
    presence.onUpdated(presenceUpdate("peer-1", "entry-a"));
    presence.onCleared("peer-1");
    pendingPath.resolve("A.md");
    await flushPromises();

    expect(workspace.dispatch.mock.calls.length).toBe(dispatchCountBeforeUpdate);
    expect(lastPresenceValues(workspace.dispatch)).toEqual({
      carets: [],
      selections: [],
    });
  });

  it("does not dispatch presence effects on keystrokes, selection, focus, or publish when solo or signed out", async () => {
    for (const connected of [true, false]) {
      const { workspace, host, triggerEditorUpdate, triggerDomEvent } = startPresence({
        paths: ["A.md", "B.md", "C.md", "D.md", "E.md"],
        focused: true,
        host: {
          hasAuthenticatedSession: () => connected,
          hasConnectedRemoteVault: () => connected,
          getPresenceEntryIds: async (paths) => paths.map((p) => `entry:${p}`),
        },
      });
      await flushPromises();
      expect(workspace.dispatch).not.toHaveBeenCalled();

      for (let i = 0; i < 10; i++) {
        triggerEditorUpdate();
        workspace.trigger("editor-change");
      }
      triggerDomEvent("blur");
      triggerDomEvent("focus");
      await vi.advanceTimersByTimeAsync(400);
      await flushPromises();

      expect(workspace.dispatch).not.toHaveBeenCalled();
      if (connected) {
        expect(host.updatePresence).toHaveBeenCalledOnce();
      }
    }
  });

  it("does not dispatch to any pane on local typing and only dispatches to affected panes on remote updates", async () => {
    const { workspace, presence, triggerEditorUpdate, triggerDomEvent } = startPresence({
      paths: ["A.md", "B.md", "C.md", "D.md", "E.md"],
      focused: true,
      host: {
        getPresenceEntryIds: async (paths) => paths.map((p) => `entry:${p}`),
        getPresencePath: async (entryId) => entryId.replace(/^entry:/, ""),
      },
    });
    await flushPromises();
    expect(workspace.dispatch).not.toHaveBeenCalled();

    presence.onUpdated(presenceUpdate("peer-1", "entry:A.md"));
    await flushPromises();
    expect(workspace.leafDispatches[0]).toHaveBeenCalledTimes(1);
    for (const dispatch of workspace.leafDispatches.slice(1)) {
      expect(dispatch).not.toHaveBeenCalled();
    }

    // Local typing, cursor movement, focus changes, and throttled publish must not dispatch.
    for (let i = 0; i < 5; i++) {
      triggerEditorUpdate();
      workspace.trigger("editor-change");
    }
    triggerDomEvent("blur");
    triggerDomEvent("focus");
    await vi.advanceTimersByTimeAsync(400);
    await flushPromises();

    expect(workspace.leafDispatches[0]).toHaveBeenCalledTimes(1);
    for (const dispatch of workspace.leafDispatches.slice(1)) {
      expect(dispatch).not.toHaveBeenCalled();
    }

    // Clearing the peer dispatches once to the affected pane and never again on repeat clears.
    presence.onCleared("peer-1");
    expect(workspace.leafDispatches[0]).toHaveBeenCalledTimes(2);
    expect(lastPresenceValues(workspace.leafDispatches[0]!)).toEqual({
      carets: [],
      selections: [],
    });

    presence.onCleared("peer-1");
    presence.onReset();
    presence.onAvailabilityChanged(false);
    expect(workspace.leafDispatches[0]).toHaveBeenCalledTimes(2);
    for (const dispatch of workspace.leafDispatches.slice(1)) {
      expect(dispatch).not.toHaveBeenCalled();
    }
  });
});

function startPresence(
  options: { paths?: string | string[]; focused?: boolean; host?: Partial<SynchPresenceHost> } = {},
) {
  const workspace = createWorkspace(options.paths ?? "A.md", options.focused);
  const host = createHost(options.host);
  const pluginHarness = createPlugin(workspace.workspace);
  const presence = new SynchOpenFilePresence(pluginHarness.plugin, host);
  presence.initialize();
  return {
    workspace,
    host,
    presence,
    triggerEditorUpdate: pluginHarness.triggerEditorUpdate,
    triggerDomEvent: pluginHarness.triggerDomEvent,
  };
}

function createHost(overrides: Partial<SynchPresenceHost> = {}): SynchPresenceHost {
  return {
    hasAuthenticatedSession: () => true,
    hasConnectedRemoteVault: () => true,
    getPresenceEntryIds: vi.fn(async (paths: readonly string[]) => paths.map(() => null)),
    getPresencePath: vi.fn(async () => null),
    setPresenceWatch: vi.fn(),
    updatePresence: vi.fn(),
    clearPresence: vi.fn(),
    setPresenceRelay: vi.fn(),
    ...overrides,
  };
}

function createPlugin(workspace: PresenceWorkspace) {
  let onEditorUpdate: (() => void) | null = null;
  const domListeners = new Map<string, () => void>();
  const plugin = {
    app: { workspace },
    registerEditorExtension: vi.fn((extension: unknown) => {
      if (Array.isArray(extension)) {
        // createSynchPresenceEditorExtension returns [synchPresenceEditorExtension, updateListener]
        const listenerFacet = extension[1] as
          | { value?: (update: { selectionSet: boolean; focusChanged: boolean }) => void }
          | undefined;
        if (listenerFacet?.value) {
          onEditorUpdate = () => listenerFacet.value!({ selectionSet: true, focusChanged: false });
        }
      }
    }),
    registerDomEvent: vi.fn((_target: unknown, event: string, callback: () => void) => {
      domListeners.set(event, callback);
    }),
    registerEvent: vi.fn(),
    registerInterval: (id: number) => id,
    register: vi.fn(),
  } as unknown as Plugin;

  return {
    plugin,
    triggerEditorUpdate() {
      onEditorUpdate?.();
    },
    triggerDomEvent(event: string) {
      domListeners.get(event)?.();
    },
  };
}

function createWorkspace(paths: string | string[], focused = false) {
  const listeners = new Map<string, () => void>();
  const dispatch = vi.fn();
  const leafDispatches: Array<ReturnType<typeof vi.fn>> = [];
  const workspaceLeaves = (Array.isArray(paths) ? paths : [paths]).map((path) => {
    const leafDispatch = vi.fn((...args: unknown[]) => {
      dispatch(...args);
    });
    leafDispatches.push(leafDispatch);
    return {
      view: {
        getMode: () => "source",
        file: { path },
        editor: {
          cm: {
            dispatch: leafDispatch,
            hasFocus: focused,
            state: {
              selection: { main: { anchor: 0, head: 0 } },
              doc: { lineAt: () => ({ number: 1, from: 0 }) },
            },
          },
        },
      },
    };
  });
  const activeLeaf = workspaceLeaves[0];
  const workspace = {
    getLeavesOfType: () => workspaceLeaves,
    activeLeaf,
    on(event: string, callback: () => void) {
      listeners.set(event, callback);
      return { unsubscribe: () => listeners.delete(event) };
    },
  } as unknown as PresenceWorkspace;

  return {
    workspace,
    dispatch,
    leafDispatches,
    setPath(nextPath: string) {
      if (activeLeaf) {
        activeLeaf.view.file.path = nextPath;
      }
    },
    trigger(event: string) {
      listeners.get(event)?.();
    },
  };
}

function presenceUpdate(presenceId: string, entryId: string): PresenceUpdatedPush {
  return {
    presenceId,
    entryId,
    userId: "user-2",
    displayName: "Peer",
    selection: {
      anchor: { line: 1, ch: 2 },
      head: { line: 1, ch: 2 },
    },
  };
}

function lastPresenceValues(dispatch: ReturnType<typeof vi.fn>): {
  carets: unknown[];
  selections: unknown[];
} {
  const transaction = dispatch.mock.lastCall?.[0] as
    | {
        effects?: Array<{ value: unknown }>;
      }
    | undefined;
  const effects = transaction?.effects ?? [];
  return {
    carets: (effects[0]?.value as unknown[] | undefined) ?? [],
    selections: (effects[1]?.value as unknown[] | undefined) ?? [],
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}
