import { binding, importDefinition, isTestApi, previousStatement, propertyName, unwrap } from "./ast.mjs";

function isAssertion(context, expression) {
  let node = unwrap(expression);
  if (node.type === "AwaitExpression") node = unwrap(node.argument);
  while (node?.type === "CallExpression" || node?.type === "MemberExpression") {
    if (node.type === "CallExpression" && isTestApi(context, node.callee, ["expect", "assert"])) return true;
    if (node.type === "MemberExpression" && isTestApi(context, node.object, ["expect", "assert"])) return true;
    node = node.type === "CallExpression" ? node.callee : node.object;
  }
  return false;
}

function positiveMilliseconds(node) {
  return node?.type === "Literal" && typeof node.value === "number" && node.value > 0;
}

function timerPromise(context, callee) {
  const member = callee.type === "MemberExpression";
  const def = importDefinition(context, member ? callee.object : callee);
  if (def && ["node:timers/promises", "timers/promises"].includes(def.parent.source.value)) {
    return member ? propertyName(callee) === "setTimeout" : def.node.imported?.name === "setTimeout";
  }
  return callee.type === "Identifier" && ["sleep", "delay"].includes(callee.name);
}

function isSleep(context, node) {
  if (node?.type === "CallExpression") {
    return positiveMilliseconds(node.arguments[0]) && timerPromise(context, node.callee);
  }
  if (node?.type !== "NewExpression" || node.callee.name !== "Promise" || binding(context, node.callee)?.defs.length) return false;
  const executor = node.arguments[0];
  if (!["ArrowFunctionExpression", "FunctionExpression"].includes(executor?.type)) return false;
  const body = executor.body;
  const statement = body.type === "BlockStatement" && body.body.length === 1 ? body.body[0] : undefined;
  const timer = statement?.type === "ReturnStatement" ? statement.argument : statement?.expression ?? body;
  if (timer?.type !== "CallExpression" || !positiveMilliseconds(timer.arguments[1])) return false;
  const [resolve] = executor.params;
  if (resolve?.type !== "Identifier") return false;
  const [callback] = timer.arguments;
  const simplyResolves = callback?.type === "ArrowFunctionExpression" && !callback.params.length &&
    callback.body.type === "CallExpression" && callback.body.callee.name === resolve.name && !callback.body.arguments.length;
  if (callback?.name !== resolve.name && !simplyResolves) return false;
  const callee = timer.callee;
  if (callee.type === "Identifier") return callee.name === "setTimeout" && !binding(context, callee)?.defs.length;
  return propertyName(callee) === "setTimeout" && ["window", "globalThis"].includes(callee.object.name) &&
    !binding(context, callee.object)?.defs.length;
}

export default {
  meta: { messages: { sleep: "Wait for the observable result or advance the test clock before asserting." } },
  create(context) {
    return {
      ExpressionStatement(statement) {
        const previous = previousStatement(statement);
        if (previous?.type !== "ExpressionStatement" || previous.expression.type !== "AwaitExpression") return;
        if (isSleep(context, previous.expression.argument) && isAssertion(context, statement.expression)) {
          context.report({ node: previous.expression, messageId: "sleep" });
        }
      },
    };
  },
};
