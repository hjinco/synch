import { binding, propertyName, unwrap } from "./ast.mjs";

// Follow destructured const bindings without treating a rest array as a single argument.
function destructuredDepth(identifier, pattern, depth) {
  const parents = [];
  for (let part = identifier; part !== pattern; part = part.parent) {
    const parent = part.parent;
    if (parent?.type === "Property" && parent.value === part) continue;
    if (parent?.type !== "ArrayPattern" && parent?.type !== "ObjectPattern") return -1;
    parents.push(parent.type);
  }
  for (const type of parents.reverse()) {
    if (type === "ObjectPattern" && depth < 2) return -1;
    depth++;
  }
  return depth;
}

// A history contains call tuples, each tuple contains the actual arguments.
// Depth 2 is a recorded argument. Greater depths are members of that argument.
function historyDepth(context, expression, seen = new Set()) {
  const node = unwrap(expression);
  if (node?.type === "Identifier") {
    const variable = binding(context, node);
    const def = variable?.defs[0];
    if (def?.type !== "Variable" || def.parent.kind !== "const" || seen.has(variable)) return -1;
    seen.add(variable);
    const depth = historyDepth(context, def.node.init, seen);
    if (depth < 0 || def.node.id.type === "Identifier") return depth;
    return destructuredDepth(variable.identifiers[0], def.node.id, depth);
  }

  if (node?.type === "CallExpression" && propertyName(node.callee) === "at") {
    const depth = historyDepth(context, node.callee.object, seen);
    return depth === 0 || depth === 1 ? depth + 1 : -1;
  }
  if (node?.type !== "MemberExpression") return -1;
  if (propertyName(node) === "calls" && propertyName(unwrap(node.object)) === "mock") return 0;

  const depth = historyDepth(context, node.object, seen);
  if (depth >= 2) return depth + 1;
  if (depth < 0 || !node.computed) return -1;
  const index = node.property;
  if (index.type === "Literal" && !/^\d+$/.test(String(index.value))) return -1;
  return depth + 1;
}

export default {
  meta: { messages: { historyCall: "Trigger this behavior through a fixture or public API. Calling a recorded argument couples the test to the mock's call history." } },
  create(context) {
    return {
      CallExpression(node) {
        // Observing a promise supplied to the host is part of verifying its result.
        if (["then", "catch", "finally"].includes(propertyName(unwrap(node.callee)))) return;
        if (historyDepth(context, node.callee) >= 2) context.report({ node, messageId: "historyCall" });
      },
    };
  },
};
