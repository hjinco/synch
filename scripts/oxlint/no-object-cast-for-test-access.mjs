import { binding, importDefinition, isProductImport, isTestApi, unwrap } from "./ast.mjs";

function inTestBody(context, node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type !== "ArrowFunctionExpression" && parent.type !== "FunctionExpression") continue;
    const call = parent.parent;
    if (call?.type !== "CallExpression" || !call.arguments.includes(parent)) continue;
    let callee = unwrap(call.callee);
    while (callee && !isTestApi(context, callee, ["it", "test"])) {
      if (callee.type === "MemberExpression") callee = unwrap(callee.object);
      else if (callee.type === "CallExpression") callee = unwrap(callee.callee);
      else break;
    }
    if (isTestApi(context, callee, ["it", "test"])) return true;
  }
  return false;
}

function isConstructedProduct(context, receiver, factories) {
  const def = binding(context, receiver)?.defs[0];
  if (def?.type !== "Variable" || def.parent.kind !== "const" || def.node.id.type !== "Identifier") return false;
  let init = unwrap(def.node.init);
  if (init?.type === "AwaitExpression") init = unwrap(init.argument);
  if (init?.type !== "NewExpression" && init?.type !== "CallExpression") return false;
  const factory = init.callee;
  if (isProductImport(context, factory)) return true;
  const imported = importDefinition(context, factory);
  return imported?.parent.source.value.startsWith(".") && factories.includes(imported.node.imported?.name);
}

function directMemberRead(node) {
  const parent = node.parent;
  if (parent.type === "MemberExpression") return parent.object === node;
  return parent.type === "VariableDeclarator" && parent.init === node && parent.id.type === "ObjectPattern";
}

function accessesMember(context, node) {
  if (directMemberRead(node)) return true;
  const declarator = node.parent;
  if (declarator.type !== "VariableDeclarator" || declarator.id.type !== "Identifier" ||
      declarator.parent.kind !== "const") return false;
  const variable = binding(context, declarator.id);
  return variable?.references.some(ref => ref.isRead() && directMemberRead(ref.identifier));
}

export default {
  meta: {
    schema: [{ type: "object", properties: { testFactories: { type: "array", items: { type: "string" } } }, additionalProperties: false }],
    messages: { castAccess: "Can this behavior be exercised through the public API? This double cast exposes members of a constructed product object." },
  },
  create(context) {
    const factories = context.options[0]?.testFactories ?? [];
    return {
      TSAsExpression(node) {
        const inner = node.expression;
        if (node.typeAnnotation.type !== "TSTypeLiteral" || inner.type !== "TSAsExpression" ||
            inner.typeAnnotation.type !== "TSUnknownKeyword" || !accessesMember(context, node)) return;
        if (isConstructedProduct(context, inner.expression, factories) && inTestBody(context, node)) {
          context.report({ node, messageId: "castAccess" });
        }
      },
    };
  },
};
