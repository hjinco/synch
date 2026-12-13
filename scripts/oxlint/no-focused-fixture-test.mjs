import { importDefinition, propertyName, unwrap } from "./ast.mjs";

// Oxlint recognizes test functions imported from Vitest. Local fixture modules
// export extended versions of those functions with the same focus modifiers.
const testFunctions = new Set(["it", "test", "describe", "suite"]);
const modifiers = new Set(["concurrent", "sequential", "skip", "skipIf", "runIf", "each", "for", "fails"]);

function isFixtureTest(context, expression) {
  let node = unwrap(expression);
  while (node?.type === "MemberExpression" || node?.type === "CallExpression") {
    const member = node.type === "CallExpression" ? unwrap(node.callee) : node;
    if (member?.type !== "MemberExpression") return false;
    const name = propertyName(member);
    if (testFunctions.has(name)) {
      const def = importDefinition(context, member.object);
      return def?.node.type === "ImportNamespaceSpecifier" && def.parent.source.value.startsWith(".");
    }
    if (!modifiers.has(name)) return false;
    node = unwrap(member.object);
  }
  const def = importDefinition(context, node);
  return def?.node.type === "ImportSpecifier" && testFunctions.has(def.node.imported.name) &&
    def.parent.source.value.startsWith(".");
}

export default {
  meta: { messages: { focused: "Remove .only so the full fixture test suite runs." } },
  create(context) {
    return {
      MemberExpression(node) {
        if (propertyName(node) === "only" && isFixtureTest(context, node.object)) {
          context.report({ node: node.property, messageId: "focused" });
        }
      },
    };
  },
};
