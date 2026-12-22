import {
  Decoration,
  EditorView,
  WidgetType,
  type DecorationSet,
} from "@codemirror/view";
import {
  RangeSetBuilder,
  StateEffect,
  StateField,
  type Extension,
  type Text,
} from "@codemirror/state";
import type {
  PresencePosition,
  PresenceSelection,
} from "@synch/sync-runtime";

export type RemotePresenceCaret = {
  presenceId: string;
  label: string;
  color: string;
  textColor?: string;
  line: number;
  ch: number;
};

export type RemotePresenceSelection = {
  presenceId: string;
  color: string;
  selection: PresenceSelection;
};

type AppliedPresence = {
  carets: RemotePresenceCaret[];
  selections: RemotePresenceSelection[];
};

const EMPTY_APPLIED_PRESENCE: AppliedPresence = {
  carets: [],
  selections: [],
};

const appliedPresenceByView = new WeakMap<EditorView, AppliedPresence>();

const setRemotePresenceCarets = StateEffect.define<RemotePresenceCaret[]>();
const setRemotePresenceSelections = StateEffect.define<RemotePresenceSelection[]>();

class PresenceCaretWidget extends WidgetType {
  constructor(
    private readonly label: string,
    private readonly color: string,
    private readonly textColor?: string,
  ) {
    super();
  }

  eq(other: PresenceCaretWidget): boolean {
    return (
      this.label === other.label &&
      this.color === other.color &&
      this.textColor === other.textColor
    );
  }

  toDOM(view: EditorView): HTMLElement {
    const body = view.dom.ownerDocument.body;
    const caret = body.createSpan({ cls: "synch-presence-caret" });
    caret.style.borderLeftColor = this.color;
    caret.setAttribute("contenteditable", "false");
    const tag = body.createSpan({ cls: "synch-presence-caret-label" });
    // Mobile editing can absorb widget text nodes into the document. Keep the
    // name out of DOM text and render it as CSS-generated content instead.
    tag.setAttribute("data-label", this.label);
    tag.style.backgroundColor = this.color;
    if (this.textColor) {
      tag.style.color = this.textColor;
    }
    caret.appendChild(tag);
    return caret;
  }

  ignoreEvent(): boolean {
    return true;
  }
}

const caretsField = StateField.define<RemotePresenceCaret[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setRemotePresenceCarets)) {
        return effect.value;
      }
    }
    return value;
  },
});

const caretDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const hasEffect = transaction.effects.some((effect) =>
      effect.is(setRemotePresenceCarets),
    );
    if (!hasEffect && !transaction.docChanged) {
      return value;
    }
    const carets = transaction.state.field(caretsField);
    if (carets.length === 0) {
      return Decoration.none;
    }
    return buildCaretDecorations(transaction.state.doc, carets);
  },
  provide: (field) => EditorView.decorations.from(field as never),
});

const selectionsField = StateField.define<RemotePresenceSelection[]>({
  create: () => [],
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(setRemotePresenceSelections)) {
        return effect.value;
      }
    }
    return value;
  },
});

const selectionDecorations = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    const hasEffect = transaction.effects.some((effect) =>
      effect.is(setRemotePresenceSelections),
    );
    if (!hasEffect && !transaction.docChanged) {
      return value;
    }
    const selections = transaction.state.field(selectionsField);
    if (selections.length === 0) {
      return Decoration.none;
    }
    return buildSelectionDecorations(transaction.state.doc, selections);
  },
  provide: (field) => EditorView.decorations.from(field as never),
});

const synchPresenceEditorExtension: Extension = [
  caretsField,
  caretDecorations,
  selectionsField,
  selectionDecorations,
];

export function createSynchPresenceEditorExtension(onUpdate: () => void): Extension {
  return [
    synchPresenceEditorExtension,
    EditorView.updateListener.of((update) => {
      if (update.selectionSet || update.focusChanged) {
        onUpdate();
      }
    }),
  ];
}

export function getMarkdownEditorView(view: {
  editor?: { cm?: unknown };
}): EditorView | null {
  const editorView = view.editor?.cm;
  if (!editorView || typeof editorView !== "object") {
    return null;
  }
  return editorView as EditorView;
}

export function applyRemotePresence(
  view: EditorView,
  carets: RemotePresenceCaret[],
  selections: RemotePresenceSelection[],
): void {
  const previous = appliedPresenceByView.get(view) ?? EMPTY_APPLIED_PRESENCE;
  if (
    caretsEqual(previous.carets, carets) &&
    selectionsEqual(previous.selections, selections)
  ) {
    return;
  }

  view.dispatch({
    effects: [
      setRemotePresenceCarets.of(carets),
      setRemotePresenceSelections.of(selections),
    ],
  });

  if (carets.length === 0 && selections.length === 0) {
    appliedPresenceByView.delete(view);
  } else {
    appliedPresenceByView.set(view, cloneAppliedPresence(carets, selections));
  }
}

function caretsEqual(
  left: readonly RemotePresenceCaret[],
  right: readonly RemotePresenceCaret[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      !a ||
      !b ||
      a.presenceId !== b.presenceId ||
      a.label !== b.label ||
      a.color !== b.color ||
      a.textColor !== b.textColor ||
      a.line !== b.line ||
      a.ch !== b.ch
    ) {
      return false;
    }
  }
  return true;
}

function selectionsEqual(
  left: readonly RemotePresenceSelection[],
  right: readonly RemotePresenceSelection[],
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (
      !a ||
      !b ||
      a.presenceId !== b.presenceId ||
      a.color !== b.color ||
      a.selection.anchor.line !== b.selection.anchor.line ||
      a.selection.anchor.ch !== b.selection.anchor.ch ||
      a.selection.head.line !== b.selection.head.line ||
      a.selection.head.ch !== b.selection.head.ch
    ) {
      return false;
    }
  }
  return true;
}

function cloneAppliedPresence(
  carets: readonly RemotePresenceCaret[],
  selections: readonly RemotePresenceSelection[],
): AppliedPresence {
  return {
    carets: carets.map((caret) => ({ ...caret })),
    selections: selections.map((remote) => ({
      ...remote,
      selection: {
        anchor: { ...remote.selection.anchor },
        head: { ...remote.selection.head },
      },
    })),
  };
}

function buildCaretDecorations(doc: Text, carets: RemotePresenceCaret[]): DecorationSet {
  if (carets.length === 0) {
    return Decoration.none;
  }
  const builder = new RangeSetBuilder<Decoration>();
  const items: Array<{ from: number; deco: Decoration }> = [];

  for (const caret of carets) {
    const pos = positionToOffset(doc, {
      line: caret.line,
      ch: caret.ch,
    });
    if (pos === null) {
      continue;
    }
    items.push({
      from: pos,
      deco: Decoration.widget({
        widget: new PresenceCaretWidget(caret.label, caret.color, caret.textColor),
        side: 1,
      }),
    });
  }

  items.sort((left, right) => left.from - right.from);
  for (const item of items) {
    builder.add(item.from, item.from, item.deco);
  }
  return builder.finish() as DecorationSet;
}

export function buildRemotePresenceSelectionDecorations(
  doc: Text,
  selections: RemotePresenceSelection[],
): DecorationSet {
  return buildSelectionDecorations(doc, selections);
}

function buildSelectionDecorations(
  doc: Text,
  selections: RemotePresenceSelection[],
): DecorationSet {
  if (selections.length === 0) {
    return Decoration.none;
  }
  const builder = new RangeSetBuilder<Decoration>();
  const items: Array<{ from: number; to: number; deco: Decoration }> = [];

  for (const remote of selections) {
    const anchor = positionToOffset(doc, remote.selection.anchor);
    const head = positionToOffset(doc, remote.selection.head);
    if (anchor === null || head === null || anchor === head) {
      continue;
    }

    const from = Math.min(anchor, head);
    const to = Math.max(anchor, head);
    items.push({
      from,
      to,
      deco: Decoration.mark({
        class: "synch-presence-selection",
        attributes: {
          style: `background-color: ${remote.color};`,
        },
      }),
    });
  }

  items.sort((left, right) => left.from - right.from || left.to - right.to);
  for (const item of items) {
    builder.add(item.from, item.to, item.deco);
  }
  return builder.finish() as DecorationSet;
}

function positionToOffset(doc: Text, position: PresencePosition): number | null {
  if (
    !Number.isInteger(position.line) ||
    position.line < 0 ||
    position.line >= doc.lines ||
    !Number.isInteger(position.ch)
  ) {
    return null;
  }

  const line = doc.line(position.line + 1);
  return Math.min(line.from + Math.max(0, position.ch), line.to);
}
