import { binding, isProductImport, isTestApi, propertyName, unwrap } from "./ast.mjs";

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
        if (propertyName(target) === "prototype" && isProductImport(context, target.object)) {
          context.report({ node, messageId: "prototype" });
        }
      },
    };
  },
};
