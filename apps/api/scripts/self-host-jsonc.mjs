import { isDeepStrictEqual as equal } from "node:util";
import {
  applyEdits,
  createScanner,
  findNodeAtLocation,
  modify,
  parseTree,
  printParseErrorCode,
  SyntaxKind,
} from "./update-jsonc-parser.mjs";

export function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Reject duplicate keys before editing. Otherwise a parser and an editor can
// disagree about which database binding the deployment actually uses.
function valueOf(node, label) {
  if (node.type === "array") return node.children.map((child) => valueOf(child, label));
  if (node.type === "object") {
    const entries = node.children.map(({ children: [key, value] }) => [
      key.value,
      valueOf(value, label),
    ]);
    const object = Object.fromEntries(entries);
    if (Object.keys(object).length !== entries.length) throw new Error(`Duplicate key in ${label}`);
    return object;
  }
  return node.value;
}

export function parseObject(text, label) {
  const errors = [];
  const root = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length) {
    const { error, offset } = errors[0];
    throw new Error(`${label} at offset ${offset}: ${printParseErrorCode(error)}`);
  }
  if (root?.type !== "object") throw new Error(`Expected an object in ${label}`);
  return valueOf(root, label);
}

// modify() deletes through the neighboring property, including its comments.
// Remove just the property and one separator. Scan past comments containing commas.
function removeProperty(text, path) {
  const root = parseTree(text, [], { allowTrailingComma: true });
  const property = findNodeAtLocation(root, path).parent;
  const siblings = property.parent.children;
  const scanner = createScanner(text, true);
  function commaAfter(node) {
    scanner.setPosition(node.offset + node.length);
    return scanner.scan() === SyntaxKind.CommaToken ? scanner.getTokenOffset() : undefined;
  }

  let start = property.offset;
  let end = start + property.length;
  const comma = commaAfter(property);
  const edits = [];
  if (comma !== undefined) {
    end = comma + 1;
  } else if (siblings.length > 1) {
    const previous = siblings[siblings.indexOf(property) - 1];
    edits.push({ offset: commaAfter(previous), length: 1, content: "" });
  }

  // Drop the line only when no other text or comments share it.
  const lineStart = text.lastIndexOf("\n", start - 1) + 1;
  const lineEnd = text.indexOf("\n", end) + 1;
  if (lineEnd && !text.slice(lineStart, start).trim() && !text.slice(end, lineEnd).trim()) {
    start = lineStart;
    end = lineEnd;
  }
  edits.push({ offset: start, length: end - start, content: "" });
  return applyEdits(text, edits);
}

// Edit individual properties to keep comments and formatting outside changes.
// Resource arrays retain local order and can only grow, so edit them in place.
export function editConfig(text, current, merged) {
  const indent = text.match(/^([ \t]+)"/m)?.[1] ?? "\t";
  const formattingOptions = {
    insertSpaces: !indent.includes("\t"),
    tabSize: indent.length,
    eol: text.includes("\r\n") ? "\r\n" : "\n",
  };
  function edit(path, before, after) {
    if (equal(before, after)) return;
    if (after === undefined) {
      text = removeProperty(text, path);
    } else if (isObject(before) && isObject(after)) {
      for (const [key, value] of Object.entries(after)) edit([...path, key], before[key], value);
      for (const key of Object.keys(before)) {
        if (!Object.hasOwn(after, key)) edit([...path, key], before[key], undefined);
      }
    } else if (
      Array.isArray(before) &&
      Array.isArray(after) &&
      after.length >= before.length &&
      before.every((item, i) => item?.binding && item.binding === after[i]?.binding)
    ) {
      after.forEach((item, i) => edit([...path, i], before[i], item));
    } else {
      text = applyEdits(text, modify(text, path, after, { formattingOptions }));
    }
  }
  edit([], current, merged);
  if (!equal(parseObject(text, "merged wrangler.jsonc"), merged)) {
    throw new Error("Could not safely apply the Wrangler changes. Review wrangler.jsonc.");
  }
  return text;
}
