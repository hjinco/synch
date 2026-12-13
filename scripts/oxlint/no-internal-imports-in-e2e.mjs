import { binding, workspacePath } from "./ast.mjs";

export default {
  meta: { messages: { internal: "Import the workspace package's public entry point or its exported test helpers in this E2E scenario." } },
  create(context) {
    function check(source) {
      const specifier = source?.type === "TemplateLiteral" && source.expressions.length === 0
        ? source.quasis[0].value.cooked : source?.value;
      if (typeof specifier !== "string") return;
      const internal = specifier.startsWith(".") || specifier.startsWith("/")
        ? /^(?:packages|apps)\/[^/]+\/src(?:\/|$)/.test(workspacePath(context.filename, specifier))
        : /^@synch\/[^/]+\/src(?:\/|$)/.test(specifier);
      if (internal) context.report({ node: source, messageId: "internal" });
    }
    return {
      ImportDeclaration(node) { check(node.source); },
      ExportNamedDeclaration(node) { check(node.source); },
      ExportAllDeclaration(node) { check(node.source); },
      ImportExpression(node) { check(node.source); },
      TSImportType(node) { check(node.source); },
      TSExternalModuleReference(node) { check(node.expression); },
      CallExpression(node) {
        if (node.callee.name === "require" && !binding(context, node.callee)?.defs.length) check(node.arguments[0]);
      },
    };
  },
};
