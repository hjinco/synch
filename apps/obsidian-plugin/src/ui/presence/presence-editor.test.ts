import {
  EditorState,
  RangeSetBuilder,
  Text,
  type TransactionSpec,
} from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "bun:test";

import {
  applyRemotePresence,
  buildRemotePresenceSelectionDecorations,
  createSynchPresenceEditorExtension,
  type RemotePresenceCaret,
  type RemotePresenceSelection,
} from "./presence-editor";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("presence editor selections", () => {
  it("decorates the selected range regardless of selection direction", () => {
    const doc = Text.of(["alpha", "bravo", "charlie"]);
    const selections: RemotePresenceSelection[] = [
      {
        presenceId: "peer-1",
        color: "hsl(120 70% 45% / 0.2)",
        selection: {
          anchor: { line: 2, ch: 3 },
          head: { line: 1, ch: 2 },
        },
      },
    ];

    const cursor = buildRemotePresenceSelectionDecorations(doc, selections).iter();
    expect(cursor).toMatchObject({
      from: 8,
      to: 15,
      value: {
        spec: {
          class: "synch-presence-selection",
          attributes: {
            style: "background-color: hsl(120 70% 45% / 0.2);",
          },
        },
      },
    });
  });

  it("does not add a range decoration for a caret or invalid position", () => {
    const doc = Text.of(["alpha"]);
    const selections: RemotePresenceSelection[] = [
      {
        presenceId: "caret",
        color: "hsl(120 70% 45% / 0.2)",
        selection: {
          anchor: { line: 0, ch: 2 },
          head: { line: 0, ch: 2 },
        },
      },
      {
        presenceId: "invalid",
        color: "hsl(200 70% 45% / 0.2)",
        selection: {
          anchor: { line: 0, ch: 2 },
          head: { line: 3, ch: 0 },
        },
      },
    ];

    expect(buildRemotePresenceSelectionDecorations(doc, selections).size).toBe(0);
  });
});

describe("presence editor dispatch and decoration guards", () => {
  it("skips view.dispatch when remote presence is unchanged, including empty-to-empty", () => {
    let state = EditorState.create({
      doc: "hello",
      extensions: createSynchPresenceEditorExtension(() => {}),
    });
    const dispatch = vi.fn((spec: TransactionSpec) => {
      state = state.update(spec).state;
    });
    const mockView = { get state() { return state; }, dispatch } as unknown as EditorView;
    const caret: RemotePresenceCaret = {
      presenceId: "peer-1",
      label: "Alice",
      color: "hsl(120 70% 45%)",
      line: 0,
      ch: 2,
    };
    const selection: RemotePresenceSelection = {
      presenceId: "peer-1",
      color: "hsl(120 70% 45% / 0.2)",
      selection: {
        anchor: { line: 0, ch: 1 },
        head: { line: 0, ch: 4 },
      },
    };

    // Initial empty-to-empty is a no-op.
    applyRemotePresence(mockView, [], []);
    expect(dispatch).not.toHaveBeenCalled();

    // Applying a peer dispatches once; identical payload is skipped.
    applyRemotePresence(mockView, [caret], [selection]);
    expect(dispatch).toHaveBeenCalledTimes(1);
    applyRemotePresence(
      mockView,
      [{ ...caret }],
      [{ ...selection, selection: { anchor: { ...selection.selection.anchor }, head: { ...selection.selection.head } } }],
    );
    expect(dispatch).toHaveBeenCalledTimes(1);

    // Moving the peer dispatches again.
    applyRemotePresence(mockView, [{ ...caret, ch: 3 }], [selection]);
    expect(dispatch).toHaveBeenCalledTimes(2);

    // Clearing dispatches once; subsequent clears are skipped.
    applyRemotePresence(mockView, [], []);
    expect(dispatch).toHaveBeenCalledTimes(3);
    applyRemotePresence(mockView, [], []);
    expect(dispatch).toHaveBeenCalledTimes(3);
  });

  it("does not rebuild decorations on solo typing or selection-only transactions", () => {
    let state = EditorState.create({
      doc: "hello world",
      extensions: createSynchPresenceEditorExtension(() => {}),
    });
    const finishSpy = vi.spyOn(RangeSetBuilder.prototype, "finish");

    // Selection-only transaction when empty.
    const beforeSelection = getPresenceDecorationSets(state);
    state = state.update({ selection: { anchor: 3 } }).state;
    const afterSelection = getPresenceDecorationSets(state);
    expect(afterSelection[0]).toBe(beforeSelection[0]);
    expect(afterSelection[1]).toBe(beforeSelection[1]);
    expect(finishSpy).not.toHaveBeenCalled();

    // Solo typing transaction (docChanged: true, empty carets/selections).
    state = state.update({ changes: { from: 11, insert: "!" } }).state;
    const afterTyping = getPresenceDecorationSets(state);
    expect(afterTyping[0]).toBe(Decoration.none);
    expect(afterTyping[1]).toBe(Decoration.none);
    expect(finishSpy).not.toHaveBeenCalled();
  });

  it("preserves decorations on selection-only updates and rebuilds on doc changes when peers exist", () => {
    let state = EditorState.create({
      doc: "hello world",
      extensions: createSynchPresenceEditorExtension(() => {}),
    });
    const view = {
      get state() { return state; },
      dispatch(spec: TransactionSpec) {
        state = state.update(spec).state;
      },
    } as unknown as EditorView;

    applyRemotePresence(
      view,
      [{ presenceId: "peer-1", label: "Alice", color: "red", line: 0, ch: 5 }],
      [{
        presenceId: "peer-1",
        color: "rgba(255, 0, 0, 0.2)",
        selection: { anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 5 } },
      }],
    );

    const finishSpy = vi.spyOn(RangeSetBuilder.prototype, "finish");
    const beforeSelection = getPresenceDecorationSets(state);
    expect(beforeSelection[0]!.size).toBe(1);
    expect(beforeSelection[1]!.size).toBe(1);

    // Selection-only transaction with active peer keeps the exact same DecorationSet instances.
    state = state.update({ selection: { anchor: 2 } }).state;
    const afterSelection = getPresenceDecorationSets(state);
    expect(afterSelection[0]).toBe(beforeSelection[0]);
    expect(afterSelection[1]).toBe(beforeSelection[1]);
    expect(finishSpy).not.toHaveBeenCalled();

    // Document edit with active peer rebuilds decorations against the updated document.
    state = state.update({ changes: { from: 0, to: 11, insert: "hi" } }).state;
    const afterDocChange = getPresenceDecorationSets(state);
    expect(finishSpy).toHaveBeenCalledTimes(2);
    expect(afterDocChange[0]!.iter().from).toBe(2);
    expect(afterDocChange[1]!.iter()).toMatchObject({ from: 1, to: 2 });
  });
});

function getPresenceDecorationSets(state: EditorState): DecorationSet[] {
  return state.facet(EditorView.decorations) as DecorationSet[];
}
