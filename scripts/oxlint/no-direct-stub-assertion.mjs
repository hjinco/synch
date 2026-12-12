import { isTestApi, previousStatement, propertyName, unwrap } from "./ast.mjs";

function sameValue(actual, expected) {
  if (!actual || !expected || actual.type !== expected.type) return false;
  if (actual.type === "Identifier") return actual.name === expected.name;
  return actual.type === "Literal" && !actual.regex && Object.is(actual.value, expected.value);
}

function stubInitializer(statement, name) {
  if (statement?.type !== "VariableDeclaration" || statement.declarations.length !== 1) return undefined;
  const [{ id, init }] = statement.declarations;
  return id.type === "Identifier" && id.name === name ? unwrap(init) : undefined;
}

function freshStubSetup(context, assertion, name) {
  const previous = previousStatement(assertion);
  let setup = stubInitializer(previous, name);
  let factory = setup?.callee?.object;
  if (previous?.type === "ExpressionStatement") {
    setup = unwrap(previous.expression);
    if (setup.callee?.object?.name !== name) return undefined;
    factory = stubInitializer(previousStatement(previous), name);
  }
  if (setup?.type === "CallExpression" && factory?.type === "CallExpression" &&
      propertyName(factory.callee) === "fn" && isTestApi(context, factory.callee.object, ["vi", "jest"])) return setup;
}

export default {
  meta: { messages: { direct: "Exercise the code that consumes this stub. This assertion only repeats its configured return value." } },
  create(context) {
    return {
      ExpressionStatement(statement) {
        let matcher = unwrap(statement.expression);
        if (matcher.type === "AwaitExpression") matcher = unwrap(matcher.argument);
        if (matcher.type !== "CallExpression" || !["toBe", "toEqual", "toStrictEqual"].includes(propertyName(matcher.callee))) return;

        let assertion = matcher.callee.object;
        const resolves = propertyName(assertion) === "resolves";
        if (resolves) assertion = assertion.object;
        if (assertion.type !== "CallExpression" || !isTestApi(context, assertion.callee, ["expect"])) return;
        const argument = unwrap(assertion.arguments[0]);
        const awaited = argument?.type === "AwaitExpression";
        const call = awaited ? unwrap(argument.argument) : argument;
        if (call?.type !== "CallExpression" || call.callee.type !== "Identifier") return;
        if (call.arguments.some(arg => arg.type !== "Identifier" && arg.type !== "Literal")) return;

        const setup = freshStubSetup(context, statement, call.callee.name);
        if (!setup || !sameValue(setup.arguments[0], matcher.arguments[0])) return;
        const methods = resolves || awaited ? ["mockResolvedValue", "mockResolvedValueOnce"] : ["mockReturnValue", "mockReturnValueOnce"];
        if (methods.includes(propertyName(setup.callee))) context.report({ node: matcher, messageId: "direct" });
      },
    };
  },
};
