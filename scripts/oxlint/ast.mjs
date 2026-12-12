import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const workspace = fileURLToPath(new URL("../../", import.meta.url));

export function workspacePath(filename, specifier) {
  return relative(workspace, resolve(dirname(filename), specifier)).split(sep).join("/");
}

export function propertyName(node) {
  if (node?.type !== "MemberExpression") return undefined;
  return node.computed ? node.property.value : node.property.name;
}

export function unwrap(node) {
  while (["TSNonNullExpression", "TSAsExpression", "TSTypeAssertion", "ChainExpression"].includes(node?.type)) {
    node = node.expression;
  }
  return node;
}

export function binding(context, node) {
  if (node?.type !== "Identifier") return undefined;
  for (let scope = context.sourceCode.getScope(node); scope; scope = scope.upper) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
  }
}

export function importDefinition(context, node) {
  const def = binding(context, node)?.defs[0];
  return def?.type === "ImportBinding" ? def : undefined;
}

export function isTestApi(context, node, names) {
  if (node?.type === "MemberExpression") {
    const def = importDefinition(context, node.object);
    return def?.node.type === "ImportNamespaceSpecifier" && isTestLibrary(def.parent.source.value) &&
      names.includes(propertyName(node));
  }
  if (node?.type !== "Identifier") return false;
  const def = binding(context, node)?.defs[0];
  if (!def) return names.includes(node.name);
  return def.type === "ImportBinding" && isTestLibrary(def.parent.source.value) &&
    names.includes(def.node.imported?.name);
}

function isTestLibrary(source) {
  return source === "vitest" || source === "@jest/globals";
}

// Only adjacent statements in the same block. Crossing another operation could
// miss a reconfiguration of a stub or mistake a later assertion for a timer wait.
export function previousStatement(statement) {
  const statements = statement.parent.body;
  if (!Array.isArray(statements)) return undefined;
  return statements[statements.indexOf(statement) - 1];
}
