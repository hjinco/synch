import { binding, importDefinition, isTestApi, propertyName, unwrap, workspacePath } from "./ast.mjs";

function productImport(context, object) {
  const owner = object.type === "MemberExpression" ? object.object : object;
  const def = importDefinition(context, owner);
  if (!def || (object !== owner && def.node.type !== "ImportNamespaceSpecifier")) return false;
  const specifier = def.parent.source.value;
  if (specifier.startsWith(".")) {
    const target = workspacePath(context.filename, specifier);
    return /^(apps|packages)\/[^/]+\/src\//.test(target) &&
      !/(?:^|\/)(?:__tests__|test-support|test-stubs)(?:\/|$)/.test(target);
  }
  return specifier.startsWith("@synch/") && !/^@synch\/(?:sync-testkit(?:\/|$)|[^/]+\/testing(?:\/|$))/.test(specifier);
}

export default {
  meta: { messages: { prototype: "Drive the acceptance scenario through the host or transport boundary instead of spying on a product prototype." } },
  create(context) {
    return {
      CallExpression(node) {
        if (propertyName(node.callee) !== "spyOn" || !isTestApi(context, node.callee.object, ["vi", "jest"])) return;
        let target = unwrap(node.arguments[0]);
        if (target?.type === "Identifier") {
          const def = binding(context, target)?.defs[0];
          if (def?.type !== "Variable" || def.parent.kind !== "const" || def.node.id.type !== "Identifier") return;
          target = unwrap(def.node.init);
        }
        if (propertyName(target) === "prototype" && productImport(context, target.object)) {
          context.report({ node, messageId: "prototype" });
        }
      },
    };
  },
};
