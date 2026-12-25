/** @jest-environment jsdom */

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "bun:test";

import {
  applyRemotePresence,
  createSynchPresenceEditorExtension,
} from "./presence-editor";

let view: EditorView | undefined;

afterEach(() => {
  view?.destroy();
  view = undefined;
  document.body.replaceChildren();
});

describe("presence caret rendering", () => {
  it("keeps peer names out of editor DOM text that mobile editing can absorb", () => {
    view = new EditorView({
      state: EditorState.create({
        doc: "hello",
        extensions: createSynchPresenceEditorExtension(() => {}),
      }),
      parent: document.body,
    });

    applyRemotePresence(view, [{
      presenceId: "peer-1",
      label: "Alice <mobile editor>",
      color: "red",
      line: 0,
      ch: 3,
    }], []);

    const caret = view.contentDOM.querySelector(".synch-presence-caret");
    expect(caret).not.toBeNull();
    expect(caret?.textContent).toBe("");
    expect(caret?.getAttribute("contenteditable")).toBe("false");
    expect(caret?.querySelector(".synch-presence-caret-label")?.getAttribute("data-label"))
      .toBe("Alice <mobile editor>");
    expect(view.contentDOM.textContent).toBe("hello");
    expect(view.state.doc.toString()).toBe("hello");
  });

  it("restores a stationary peer after the same view gets a fresh editor state", () => {
    const createState = () => EditorState.create({
      doc: "hello",
      extensions: createSynchPresenceEditorExtension(() => {}),
    });
    view = new EditorView({ state: createState(), parent: document.body });
    const carets = [{ presenceId: "peer", label: "Ada", color: "red", line: 0, ch: 2 }];
    const selections = [{
      presenceId: "peer",
      color: "red",
      selection: { anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 2 } },
    }];
    applyRemotePresence(view, carets, selections);
    view.setState(createState());
    expect(view.contentDOM.querySelector(".synch-presence-caret")).toBeNull();

    applyRemotePresence(view, carets, selections);
    expect(view.contentDOM.querySelector(".synch-presence-caret")).not.toBeNull();
    expect(view.contentDOM.querySelector(".synch-presence-selection")).not.toBeNull();
  });

  it("applies explicit inline label textColor and updates when textColor changes", () => {
    view = new EditorView({
      state: EditorState.create({
        doc: "hello",
        extensions: createSynchPresenceEditorExtension(() => {}),
      }),
      parent: document.body,
    });

    applyRemotePresence(view, [{
      presenceId: "peer-yellow",
      label: "Ada",
      color: "hsl(60 70% 45%)",
      textColor: "#000000",
      line: 0,
      ch: 2,
    }], []);

    const label = view.contentDOM.querySelector(".synch-presence-caret-label") as HTMLElement | null;
    expect(label).not.toBeNull();
    expect(label?.textContent).toBe("");
    expect(label?.getAttribute("data-label")).toBe("Ada");
    expect(label?.style.color).toBe("rgb(0, 0, 0)");

    applyRemotePresence(view, [{
      presenceId: "peer-yellow",
      label: "Ada",
      color: "hsl(60 70% 45%)",
      textColor: "#ffffff",
      line: 0,
      ch: 2,
    }], []);

    const updatedLabel = view.contentDOM.querySelector(".synch-presence-caret-label") as HTMLElement | null;
    expect(updatedLabel?.style.color).toBe("rgb(255, 255, 255)");
    expect(updatedLabel?.textContent).toBe("");
    expect(view.contentDOM.textContent).toBe("hello");
  });
});
